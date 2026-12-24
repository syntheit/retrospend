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
// What the phone did by itself (`job`: posting, closing, freezing) is not sent:
// the server does that work again for an account it can read.
import { callOn, type RetrospendClient } from "@retrospend/api-client";
import { contract } from "@retrospend/api-contract";
import {
	type Entry,
	openActionLog,
	type Settled,
} from "@retrospend/device-sync/action-log";
import type {
	DurableStore,
	Outcome,
	Refusal,
} from "@retrospend/device-sync/types";
import type { Timed } from "./host";

export interface SendOnParts {
	/** The app's client, for an account the person said is not protected. */
	api: RetrospendClient;
	timed: Timed;
	actions: DurableStore;
	now(): number;
	newName(): string;
	onProgress(done: number, total: number): void;
}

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

/** The fields a route takes, from the contract. */
function fieldsOf(route: readonly string[]): Json {
	let node: unknown = contract;
	for (const key of route) node = isObject(node) ? node[key] : undefined;
	const { "~orpc": def } = (node ?? {}) as {
		"~orpc"?: { inputSchema?: { shape?: Json } };
	};
	return def?.inputSchema?.shape ?? {};
}

/**
 * What is sent for an action. A row it made keeps the id it has here, so a copy
 * the server already has is recognized. An edit names the version the person
 * saw, so one the other phone changed since is refused and not written over.
 */
function callOf({ action, base, outcome }: Entry): unknown {
	const input = action.input;
	if (!isObject(input)) return input;
	const fields = fieldsOf(action.route);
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

/** Not an answer about the action: nothing is settled, and the same call is made again later. */
const isNoAnswer = (status: number | undefined, code: string | undefined) =>
	status === undefined ||
	status >= 500 ||
	[401, 408, 429].includes(status) ||
	code === "protected_account" ||
	code === "idempotency_in_progress";

/**
 * Sends what waits. Rejects at the first call that gets no answer, and when the
 * server says the account is protected after all; what was settled until then
 * stays settled, and another run goes on from there.
 */
export async function sendOn(parts: SendOnParts): Promise<void> {
	const { api, timed, actions, now } = parts;
	const log = await openActionLog(actions, now, parts.newName);
	const words = new Map<string, string>();
	const held = new Set<string>();
	const heldKeys = new Set<string>();
	// What an earlier run settled.
	for (const { outcome, sentOutcome } of log.entries.values())
		learn(words, answerOf(outcome), answerOf(sentOutcome));
	const hold = (entry: Entry) => {
		heldKeys.add(entry.action.key);
		for (const id of rowsOf(entry)) held.add(id);
	};
	for (const { kind, entry } of log.issues.values())
		if (kind === "refused" && entry) hold(entry);

	const settle = (settled: Settled) =>
		log.settle(
			{ id: "", base: 0, wrote: {}, settles: [settled], undo: [] },
			now(),
		);
	const list = (entry: Entry, error: Refusal) => {
		hold(entry);
		const { action } = entry;
		return settle({
			key: action.key,
			issue: { id: action.key, kind: "refused", action, error, entry },
		});
	};

	const waiting = log.pending();
	for (const [i, entry] of waiting.entries()) {
		parts.onProgress(i, waiting.length);
		const { key, route, job } = entry.action;
		// Or listed by a run that stopped before it could mark the action.
		if (job || log.issues.get(key)?.kind === "refused") {
			await settle({ key });
			continue;
		}
		const isHeld =
			(entry.undoes && heldKeys.has(entry.undoes.key)) ||
			[...texts(entry.action.input)].some((text) => held.has(text));
		if (isHeld) {
			await list(entry, { code: "held", status: 424 });
			continue;
		}
		try {
			const value = await timed((o) =>
				callOn(api)(route, inTheirWords(words, callOf(entry)), {
					...o,
					context: { idempotencyKey: key },
				}),
			);
			learn(words, answerOf(entry.outcome), value);
			await settle({ key, outcome: { ok: true, value } });
		} catch (error) {
			const { status, code, data } = (error ?? {}) as Partial<Refusal>;
			if (isNoAnswer(status, code)) throw error;
			if (ALREADY.has(code ?? ""))
				await settle({ key, outcome: entry.outcome });
			else
				await list(entry, {
					code: code ?? "refused",
					status: status as number,
					...(data !== undefined && { data }),
				});
		}
	}
}
