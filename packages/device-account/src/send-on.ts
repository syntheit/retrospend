// Protection was turned off on another phone while this one held writes nobody
// else has. The vault they were made for is gone, but an action is an ordinary
// API call, so once the person confirmed here, they are made that way: in
// order, each under its own key, so a crash or a second try books nothing
// twice.
//
// The phone answered each of them when it was made, with ids, versions and undo
// tokens of its own. The server's answers name others, so what a later action
// says is put in the server's words first. An action the server refuses is
// listed with its input, and so is a later one about the same thing: it is held
// with the first, never sent alone.
//
// It is listed as it was sent, in the server's words, because the ledger that
// explained the phone's own is gone by the time the person decides.
//
// What the phone did by itself (`job`: posting, closing, freezing) is not sent:
// the server does that work again for an account it can read.
import { callOn, type RetrospendClient } from "@retrospend/api-client";
import { contract } from "@retrospend/api-contract";
import { canonicalJson } from "@retrospend/crypto";
import {
	type ActionLog,
	type Aside,
	countUnsent,
	type Entry,
	keepKeyOf,
	openActionLog,
	type Settled,
} from "@retrospend/device-sync/action-log";
import { plainExpenseOf } from "@retrospend/device-sync/plain-expense";
import type {
	DurableStore,
	Issue,
	Outcome,
	Refusal,
} from "@retrospend/device-sync/types";
import { MARKER } from "./durable-part";
import type { Timed } from "./host";
import { createKeepOff } from "./keep-off";

export interface SendOnParts {
	/** The app's client, for an account the person said is not protected. */
	api: RetrospendClient;
	/**
	 * A client that reaches the server and nothing else, given only once the server
	 * said, just now, that the account is not protected; rejects otherwise. Without
	 * it no choice is kept here.
	 */
	ordinary?(): Promise<RetrospendClient>;
	timed: Timed;
	actions: DurableStore;
	now(): number;
	newName(): string;
	onProgress(done: number, total: number): void;
	signal?: AbortSignal;
}

type KeptIssue =
	ActionLog["issues"] extends ReadonlyMap<string, infer I> ? I : never;
type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json =>
	typeof value === "object" && value !== null;

/** Fields whose text each side makes for itself. */
const OWN_WORDS = /^(id|.*Id|.*[uU]pdatedAt|undo|redo)$/;

/** Learns how the server calls what this phone called something else. */
function learn(words: Map<string, string>, mine: unknown, theirs: unknown) {
	if (!isObject(mine) || !isObject(theirs)) return;
	for (const [key, value] of Object.entries(mine)) {
		const other = theirs[key];
		if (typeof value !== "string") learn(words, value, other);
		else if (typeof other === "string" && OWN_WORDS.test(key))
			words.set(value, other);
	}
}
function inTheirWords(
	words: ReadonlyMap<string, string>,
	value: unknown,
): unknown {
	if (typeof value === "string") return words.get(value) ?? value;
	if (Array.isArray(value)) return value.map((v) => inTheirWords(words, v));
	if (!isObject(value)) return value;
	return Object.fromEntries(
		Object.entries(value).map(([k, v]) => [k, inTheirWords(words, v)]),
	);
}

const answerOf = (outcome: Outcome | undefined) =>
	outcome?.ok ? outcome.value : undefined;

/** The rows an action is about: the one it names, and those its answer is. */
function rowsOf({ action, outcome }: Pick<Entry, "action" | "outcome">) {
	const input = isObject(action.input) ? action.input : {};
	const value = answerOf(outcome);
	const answered = isObject(value) ? [value, ...Object.values(value)] : [];
	return [input, input.params, ...answered].flatMap((v) =>
		isObject(v) && typeof v.id === "string" ? [v.id] : [],
	);
}
function* texts(value: unknown): Generator<string> {
	if (typeof value === "string") yield value;
	else if (isObject(value))
		for (const v of Object.values(value)) yield* texts(v);
}

type RouteDef = { inputSchema?: { shape?: Json } };
/** A route of the contract; undefined for what only the phone runs (a Keep, a link). */
function routeOf(route: readonly string[]): RouteDef | undefined {
	let node: unknown = contract;
	for (const key of route) node = isObject(node) ? node[key] : undefined;
	return (node as { "~orpc"?: RouteDef } | undefined)?.["~orpc"];
}

/**
 * What is sent for an action. A row it made keeps the id it has here, so a copy
 * the server already has is recognized. An edit names the version the person
 * saw, so one the other phone changed since is refused and not written over.
 */
function callOf({ action, base, outcome }: Entry): unknown {
	const input = action.input;
	if (!isObject(input)) return input;
	const fields = routeOf(action.route)?.inputSchema?.shape ?? {};
	const added: Json = {};
	if ("id" in fields && input.id === undefined && !base) {
		const [made] = rowsOf({ action, outcome });
		if (made) added.id = made;
	}
	for (const version of ["expectedUpdatedAt", "expectedVersion"])
		if (version in fields && input[version] === undefined && base?.[version])
			added[version] = base[version];
	return { ...input, ...added };
}

/** Refusals that say the server has it already: under this very id, or for this very due date. */
const ALREADY = new Set(["id_taken", "recurring_already_posted"]);

/** Moves on every write, so it says nothing about what a row holds. */
const STAMPS = new Set(["updatedAt", "createdAt", "version"]);
const contentOf = (row: Json) =>
	canonicalJson(
		JSON.parse(
			JSON.stringify(row, (key, value) =>
				STAMPS.has(key) ? undefined : value,
			),
		),
	);

/** Not an answer about the action: nothing is settled, and the same call is made again later. */
const isNoAnswer = (status: number | undefined, code: string | undefined) =>
	status === undefined ||
	status >= 500 ||
	[401, 408, 429].includes(status) ||
	code === "protected_account" ||
	code === "idempotency_in_progress";

/** The refusal of an action that builds on a refused one. */
const HELD: Refusal = { code: "held", status: 424 };

/** Where the log keeps what was set aside. */
const ASIDE = "aside:";
interface Asides {
	/** The keys of the actions that would put such a choice back. */
	keeps: ReadonlySet<string>;
	/** The rows of the choices, and those of them that only a Keep brings back. */
	rows: ReadonlySet<string>;
	added: ReadonlySet<string>;
}
type Choice = Extract<Issue, { kind: "set_aside" }>;
/** What these choices say, by id; null for one that cannot be read. */
function asidesOf(
	choices: Iterable<readonly [id: string, Partial<Choice> | null]>,
): Asides {
	const keeps = new Set<string>();
	const rows = new Set<string>();
	const added = new Set<string>();
	for (const [id, choice] of choices) {
		keeps.add(keepKeyOf(id));
		for (const { rowId, change } of choice?.rows ?? []) {
			rows.add(rowId);
			if (change === "added") added.add(rowId);
		}
	}
	return { keeps, rows, added };
}
/** Every choice that is stored, whatever becomes of it. */
async function asidesIn(actions: DurableStore): Promise<Asides> {
	const choices: [string, Partial<Choice> | null][] = [];
	for (const key of await actions.keys(ASIDE)) {
		const value = await actions.get(key);
		choices.push([key.slice(ASIDE.length), value ? JSON.parse(value) : null]);
	}
	return asidesOf(choices);
}
/** Whether an action takes a choice out again that was never sent: the choice is the person's to make once more, and this is none any more. */
const takesOutKept = (
	{ undoes }: Pick<Partial<Entry>, "undoes">,
	keeps: ReadonlySet<string>,
): boolean => undoes !== undefined && keeps.has(undoes.key);
/** What only a phone knows how to do: there is no route to send it to. */
const NO_ROUTE: Refusal = { code: "no_route", status: 404 };
const NOT_LISTED: Refusal = { code: "not_listed", status: 409 };

/**
 * What becomes of each waiting action when it is sent, asked in their order:
 * `drop` is never a call, `held` builds on a refused one, or is about a row of a
 * choice nobody decided on yet, or names one that only the choice has; `no_route`
 * is refused here. `hold` marks a refused one, so that what builds on it waits
 * with it.
 */
function sorting(refused: readonly KeptIssue[], asides: Asides) {
	const { keeps } = asides;
	const rows = new Set<string>();
	const keys = new Set<string>();
	const hold = (entry: Entry) => {
		keys.add(entry.action.key);
		for (const id of rowsOf(entry)) rows.add(id);
	};
	for (const issue of refused)
		if (issue.kind === "refused" && issue.entry) hold(issue.entry);
	return {
		hold,
		of(entry: Entry, isListed: boolean): "send" | "drop" | "held" | "no_route" {
			// Without an outcome a Keep leaves its choice undecided, so it is listed
			// again, and its undo goes with it. Or it was listed by a run that
			// stopped before it could mark it.
			const { action } = entry;
			if (action.job || isListed || keeps.has(action.key)) return "drop";
			if (takesOutKept(entry, keeps)) return "drop";
			if (
				(entry.undoes && keys.has(entry.undoes.key)) ||
				[...texts(action.input)].some(
					(text) => rows.has(text) || asides.added.has(text),
				) ||
				rowsOf(entry).some((id) => asides.rows.has(id))
			)
				return "held";
			return routeOf(action.route) ? "send" : "no_route";
		},
	};
}

/** How many of the waiting actions sending puts on the server, as far as that can be told before the server answers. It only reads. */
export async function countSendable(actions: DurableStore): Promise<number> {
	const read = async <T>(key: string) => {
		const value = await actions.get(key);
		return value === null ? null : (JSON.parse(value) as T);
	};
	const issues = new Map<string, KeptIssue>();
	for (const key of await actions.keys("issue:")) {
		const issue = await read<KeptIssue>(key);
		if (issue) issues.set(issue.id, issue);
	}
	const sort = sorting([...issues.values()], await asidesIn(actions));
	let sendable = 0;
	// Their keys are numbered, so this is the order they were made in.
	for (const key of (await actions.keys("action:")).sort()) {
		const entry = await read<Partial<Entry>>(key);
		if (!entry?.action || entry.sentAt) continue;
		const made = entry as Entry;
		const isListed = issues.get(made.action.key)?.kind === "refused";
		const becomes = sort.of(made, isListed);
		if (becomes === "held" || becomes === "no_route") sort.hold(made);
		if (becomes === "send") sendable++;
	}
	return sendable;
}

/** Changes of the person's own that only this phone has: not sent, or refused or set aside and undecided. One that cannot be read counts. */
export function countToSend(actions: DurableStore): Promise<number> {
	return countUnsent(actions, (entries) => {
		const held = new Set(entries.map(([, key]) => key));
		const keeps = new Set(
			entries.flatMap(([name, key]) =>
				name === "aside" ? [keepKeyOf(key.slice(ASIDE.length))] : [],
			),
		);
		const out = new Set<string>();
		for (const [name, key, value] of entries) {
			if (name !== "action" || value === null) continue;
			const entry = JSON.parse(value) as Partial<Entry>;
			const { action, sentAt } = entry;
			if (!action || sentAt) continue;
			// The phone's own work, and a Keep, whose choice is counted already.
			if (action.job || keeps.has(action.key)) out.add(key);
			// Its undo, and the choice that listed again.
			else if (takesOutKept(entry, keeps)) {
				out.add(key);
				if (held.has(ASIDE + action.key)) out.add(ASIDE + action.key);
			}
		}
		return out;
	});
}

export async function openSendOn(parts: SendOnParts) {
	const { api, timed, actions, now } = parts;
	const log = await openActionLog(actions, now, parts.newName);
	const refused = () =>
		[...log.issues.values()].flatMap((i) => (i.kind === "refused" ? [i] : []));
	/** What was set aside and nobody decided about. There are no rows here to keep it in: what an ordinary call can't say is a file and no more. */
	const setAside = (): Issue[] =>
		log.asides().map((aside) => ({
			id: aside.id,
			kind: "set_aside",
			at: aside.at,
			rows: aside.rows,
			...(aside.ended && { ended: true }),
			...(!(parts.ordinary && plainExpenseOf(aside).ok) && {
				keeps: "export",
			}),
		}));

	/** Makes the call. A refusal is answered; no answer rejects. */
	async function send(
		{ route, key }: Pick<Entry["action"], "route"> & { key?: string },
		input: unknown,
		to = api,
	): Promise<Outcome> {
		try {
			const value = await timed((o) =>
				callOn(to)(route, input, {
					...o,
					...(parts.signal && { signal: parts.signal }),
					context: key ? { idempotencyKey: key } : {},
				}),
			);
			return { ok: true, value };
		} catch (error) {
			const { status, code, data } = (error ?? {}) as Partial<Refusal>;
			if (isNoAnswer(status, code)) throw error;
			return {
				ok: false,
				error: {
					code: code ?? "refused",
					status: status as number,
					...(data !== undefined && { data }),
				},
			};
		}
	}

	/**
	 * Whether the server holds what a refused change says. An upload can have
	 * been stored without this phone hearing so, and came back with the rows
	 * when protection was turned off: that is no refusal to tell anyone about.
	 */
	async function isThere(entry: Entry, refusal: Refusal): Promise<boolean> {
		const { route, input } = entry.action;
		const verb = route.at(-1);
		if (verb === "delete") return refusal.code === "not_found";
		const get = [...route.slice(0, -1), "get"];
		if (verb !== "update" || !routeOf(get) || !isObject(input)) return false;
		// The row as this edit left it, or a later one that went up with it. An
		// answer is the row itself or has it in a field.
		const mine = [...log.entries.values()]
			.filter(({ n }) => n >= entry.n)
			.map(({ outcome }) => answerOf(outcome))
			.flatMap((answer) =>
				isObject(answer) ? [answer, ...Object.values(answer)] : [],
			)
			.filter((row): row is Json => isObject(row) && row.id === input.id);
		if (mine.length === 0) return false;
		const theirs = await send({ route: get }, { id: input.id });
		if (!theirs.ok || !isObject(theirs.value)) return false;
		const stored = contentOf(theirs.value);
		return mine.some((row) => contentOf(row) === stored);
	}

	/**
	 * Sends what waits. Rejects at the first call that gets no answer, and when
	 * the server says the account is protected after all; what was settled until
	 * then stays settled, and another run goes on from there.
	 */
	async function sendAll(): Promise<void> {
		const words = new Map<string, string>();
		// What an earlier run settled.
		for (const { outcome, sentOutcome } of log.entries.values())
			learn(words, answerOf(outcome), answerOf(sentOutcome));
		const settle = (settled: Settled) =>
			log.settle(
				{ id: "", base: 0, wrote: {}, settles: [settled], undo: [] },
				now(),
			);
		const sort = sorting(refused(), await asidesIn(actions));
		const waiting = log.pending();
		for (const [i, entry] of waiting.entries()) {
			if (parts.signal?.aborted)
				throw Object.assign(new Error("stopped"), { name: "AbortError" });
			parts.onProgress(i, waiting.length);
			const { action } = entry;
			const { key } = action;
			const becomes = sort.of(entry, log.issues.get(key)?.kind === "refused");
			if (becomes === "drop") {
				await settle({ key });
				continue;
			}
			const input = inTheirWords(words, callOf(entry));
			const outcome: Outcome =
				becomes === "held"
					? { ok: false, error: HELD }
					: becomes === "no_route"
						? { ok: false, error: NO_ROUTE }
						: await send(action, input);
			if (outcome.ok) {
				learn(words, answerOf(entry.outcome), outcome.value);
				await settle({ key, outcome });
			} else if (
				ALREADY.has(outcome.error.code) ||
				(becomes !== "held" && (await isThere(entry, outcome.error)))
			)
				await settle({ key, outcome: entry.outcome });
			else {
				sort.hold(entry);
				await settle({
					key,
					issue: {
						id: key,
						kind: "refused",
						// The server keeps its answer to the old key.
						action: { ...action, input, key: parts.newName() },
						error: outcome.error,
						entry,
					},
				});
			}
		}
		parts.onProgress(waiting.length, waiting.length);
	}

	/** Whether what this one was held with is undecided: a refused action, or a choice. */
	const isHeld = async (issue: KeptIssue): Promise<boolean> => {
		const { entry } = issue;
		if (!entry) return false;
		const before = refused().filter(
			(other) => other.entry && other.entry.n < entry.n,
		);
		const sort = sorting(before, await asidesIn(actions));
		return sort.of(entry, false) === "held";
	};

	/** What was held names a row as this phone did: from here on as the server does. */
	async function rename(words: ReadonlyMap<string, string>, but?: string) {
		for (const other of refused())
			if (other.id !== but)
				await log.list({
					...other,
					action: {
						...other.action,
						input: inTheirWords(words, other.action.input),
					},
				});
	}

	/** Sends a refused action once more. One that builds on another waits for that one. */
	async function sendAgain(id: string): Promise<Outcome> {
		const issue = refused().find((i) => i.id === id);
		if (!issue) return { ok: false, error: NOT_LISTED };
		if (await isHeld(issue)) return { ok: false, error: HELD };
		if (!routeOf(issue.action.route)) return { ok: false, error: NO_ROUTE };
		const { action, entry } = issue as KeptIssue & {
			action: Entry["action"];
		};
		const outcome = await send(action, action.input);
		if (!outcome.ok && !ALREADY.has(outcome.error.code)) {
			await log.list({
				...issue,
				action: { ...action, key: parts.newName() },
				error: outcome.error,
			});
			return outcome;
		}
		const words = new Map<string, string>();
		if (outcome.ok) learn(words, answerOf(entry?.outcome), outcome.value);
		await rename(words, id);
		await log.dropIssue(id);
		return { ok: true, value: null };
	}

	/** The changes that wait for this very choice, and those that build on them, in their order. */
	function heldBy(aside: Aside): string[] {
		const sort = sorting([], asidesOf([[aside.id, aside]]));
		return refused()
			.filter(({ entry, error }) => entry && error.code === HELD.code)
			.sort((a, b) => (a.entry as Entry).n - (b.entry as Entry).n)
			.flatMap(({ id, entry }) => {
				if (sort.of(entry as Entry, false) !== "held") return [];
				sort.hold(entry as Entry);
				return [id];
			});
	}

	/**
	 * The server has all of the choice: it goes, and what waited for it is sent.
	 * One that is refused, or gets no answer, stays in the list.
	 */
	async function settleKept(
		aside: Aside,
		words: ReadonlyMap<string, string>,
	): Promise<void> {
		const waited = heldBy(aside);
		// First: an app that stops in between still sends them for the right row.
		await rename(words);
		await log.dropAside(aside.id);
		try {
			for (const id of waited) await sendAgain(id);
		} catch {
			// The choice is kept all the same.
		}
	}

	const { ordinary } = parts;
	const keepOff =
		ordinary &&
		createKeepOff({
			log,
			newName: parts.newName,
			async server() {
				const to = await ordinary();
				return (call, input) => send(call, input, to);
			},
			settle: settleKept,
		});

	return {
		sendAll,
		issues: (): Issue[] => [...refused(), ...setAside()],
		/** Sends a refused action once more, or keeps a choice; the value of a Keep may have an `undo`. */
		async retry(id: string, kind: Issue["kind"]): Promise<Outcome> {
			if (kind === "refused") return sendAgain(id);
			if (kind === "set_aside" && keepOff) return keepOff.keep(id);
			return { ok: false, error: NOT_LISTED };
		},
		/** What keeping a choice changes, by the server's own dry run, or why it can't be kept. Writes nothing. */
		preview: async (id: string): Promise<Outcome> =>
			keepOff?.preview(id) ?? { ok: false, error: NOT_LISTED },
		/** Takes a kept choice out again and lists it once more. `token`: the `undo` of that Keep. */
		undoKeep: async (token: string): Promise<Outcome> =>
			keepOff?.undo(token) ?? { ok: false, error: NOT_LISTED },
		async discard(
			id: string,
			kind: Issue["kind"],
		): Promise<"done" | "not_listed"> {
			const all: Issue[] = [...refused(), ...setAside()];
			if (!all.some((i) => i.id === id && i.kind === kind)) return "not_listed";
			await (kind === "set_aside" ? log.dropAside(id) : log.dropIssue(id));
			return "done";
		},
	};
}
export type SendOn = Awaited<ReturnType<typeof openSendOn>>;

/**
 * What stays when the rest of the protected account goes: the refused changes
 * and what was set aside, until the person decided about them; and the marker,
 * for the caller to clear once everything went (durable-part.ts).
 */
export async function dropAllButRefused(actions: DurableStore): Promise<void> {
	for (const key of await actions.keys("")) {
		if (key.startsWith(ASIDE) || key === MARKER) continue;
		if (key.startsWith("issue:")) {
			const value = await actions.get(key);
			if (value && (JSON.parse(value) as KeptIssue).kind === "refused")
				continue;
		}
		await actions.delete(key);
	}
}
