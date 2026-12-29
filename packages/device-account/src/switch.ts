// Turning protection on, and what both switches share (e2ee-plan-2026-12-24,
// part 6); turning it off is turn-off.ts. Nothing here changes what the phone
// believes or keeps; the lifecycle does, once a commit is known to have happened.
//
// On, while the account is still plain: read everything the way the server
// answers it, seal every row, upload them, read them back into a fresh store,
// and hold the server's own code over that copy against the server's answers.
// Only then the commit, which checks that nothing moved. Everything before it
// can stop at any point and leaves the account as it was. The vault is emptied
// before the first upload of each try, so nothing an earlier one left is in the
// way, and none of its commits can land any more (`emptyVault`).
import { callOn, type RetrospendClient } from "@retrospend/api-client";
import {
	isRecordModel,
	recordSpec,
} from "@retrospend/api-contract/protection-inventory";
import type { WireRecord } from "@retrospend/api-contract/protection-rows";
import { canonicalJson, RECORD_SCHEMA_VERSION } from "@retrospend/crypto";
import {
	beginPeriod,
	type DurableStore,
	newPeriod,
	type ProtectedStore,
	uploadAll,
} from "@retrospend/device-sync";
import type { Marker, MarkerStore } from "./durable-part";
import type { AccountHost, Timed } from "./host";
import { namedZone } from "./named-zone";
import { personalReads, type Read } from "./reads";
import {
	gotNoAnswer,
	type Progress,
	REFUSALS,
	type Reason,
	type Refused,
	type Settled,
	type StopWord,
	type TurnOnStep,
	type TurnResult,
} from "./turn";

export interface SwitchParts {
	api: RetrospendClient;
	/** `long` is for a commit, which rewrites the whole account. */
	timed: { short: Timed; long: Timed };
	/** Its `now` is the server's clock, so both sides answer for the same day. */
	host: AccountHost;
	/**
	 * The sign-in secret, from the password the person just typed; null when they
	 * typed none. It lives as long as this run: the commit, which proves it, comes
	 * last, and the server puts no time on it.
	 */
	authKey: string | null;
	/** Writes only this phone has. */
	unsent(): Promise<number>;
	marker: MarkerStore;
	newKey(): string;
	onProgress(progress: Progress): void;
	signal: AbortSignal;
}

/** Ends a flow with its result. `detail` is a word of our own, or what something else is called or answered (`said`). */
export class Stop extends Error {
	readonly result: Refused;
	constructor(
		reason: Reason,
		detail?: StopWord | { said: string },
		without = false,
	) {
		super(reason);
		this.result = {
			ok: false,
			reason,
			...(detail && {
				detail: typeof detail === "string" ? detail : detail.said,
			}),
			...(without && { without }),
		};
	}
}

/** And a refusal that has a code of its own. `conflict`: another phone uploaded at the same time. */
const CODES: Readonly<Record<string, Reason>> = {
	wrong_password: "password",
	conflict: "changed",
};

/** What a failure means to the person. */
export function resultOf(error: unknown): Refused {
	if (error instanceof Stop) return error.result;
	const { code, name, data } = (error ?? {}) as {
		code?: string;
		name?: string;
		data?: unknown;
	};
	const why = reasonOf(code ?? name ?? "", data);
	const reason = { ...CODES, ...REFUSALS }[why];
	const { rows } = (data ?? {}) as Pick<Refused, "rows">;
	if (reason === "rows_invalid" && rows) return { ok: false, reason, rows };
	// Several refusals come to this one, so it says which.
	if (reason)
		return new Stop(reason, reason === "changed" ? { said: why } : undefined)
			.result;
	return gotNoAnswer(error)
		? new Stop("offline").result
		: new Stop("failed", { said: why }).result;
}

const EXPORT_PAGE = 1000;
const TRIES = 3;
export const WAIT_MS = 2000;

export function report(
	{ signal, onProgress }: SwitchParts,
	step: TurnOnStep,
	done: number,
	total: number,
) {
	if (signal.aborted) throw new Stop("failed", "stopped");
	onProgress({ step, done, total });
}

const LONGEST_WAIT_S = 60;

/**
 * The parts, with every read and upload waiting as long as the server says
 * when it is asked too much at once: a turn-on makes some hundred calls, and
 * one that starts over more than the server takes in a minute.
 */
export function patient<P extends SwitchParts>(parts: P): P {
	const { host, signal } = parts;
	const wait =
		(timed: Timed): Timed =>
		async (call) => {
			for (let tries = 1; ; tries++)
				try {
					return await timed(call);
				} catch (error) {
					const { status, data } = (error ?? {}) as {
						status?: number;
						data?: { retryAfter?: number };
					};
					const seconds = data?.retryAfter ?? 0;
					if (
						status !== 429 ||
						seconds === 0 ||
						seconds > LONGEST_WAIT_S ||
						tries > TRIES ||
						signal.aborted
					)
						throw error;
					await host.sleep(seconds * 1000);
				}
		};
	const direct = wait((call) => call({}));
	return {
		...parts,
		timed: { short: wait(parts.timed.short), long: wait(parts.timed.long) },
		host: {
			...host,
			vault: {
				...host.vault,
				changes: (q) => direct(() => host.vault.changes(q)),
			},
			rows: {
				shared: () => direct(() => host.rows.shared()),
				rates: () => direct(() => host.rows.rates()),
			},
		},
	};
}

/** Another call with this key is still at work: the answer comes when it is done. */
const RUNNING = "idempotency_in_progress";
/** Longer than any commit runs on the server. */
const RUNNING_TRIES = 200;

/** Refused because protection is where the call leads, or, of an emptying, because it is on. */
const isThereAlready = (error: unknown): boolean => {
	const { code, data } = (error ?? {}) as { code?: string; data?: unknown };
	return reasonOf(code ?? "", data) === "wrong_state";
};

/** Sends a commit until it is answered, always under one key. False: it may or may not have happened. */
export async function commit(
	parts: SwitchParts,
	flow: Marker["flow"],
	send: (options: {
		signal?: AbortSignal;
		context: { idempotencyKey: string };
	}) => Promise<unknown>,
	/** A try got no answer: it may land later, whatever the next one is told. */
	onLost: () => void = () => undefined,
): Promise<boolean> {
	report(parts, "finishing", 0, 1);
	const idempotencyKey = parts.newKey();
	await parts.marker.set({ flow, sent: idempotencyKey });
	let running = 0;
	for (let tries = 1; ; tries++) {
		try {
			await parts.timed.long((o) =>
				send({ ...o, context: { idempotencyKey } }),
			);
			return true;
		} catch (error) {
			const { status, code } = (error ?? {}) as {
				status?: number;
				code?: string;
			};
			if (code === RUNNING) {
				if (++running === RUNNING_TRIES) return false;
				tries--;
				await parts.host.sleep(WAIT_MS);
				continue;
			}
			if (isThereAlready(error)) throw new Conflict();
			if (status !== undefined && status < 500) throw error;
			onLost();
			if (tries >= TRIES) return false;
			await parts.host.sleep(WAIT_MS * tries);
		}
	}
}

/** The commit proves it to the server, so a flow without it stops before it starts. */
export function secretOf({ authKey }: SwitchParts): string {
	if (!authKey) throw new Stop("password");
	return authKey;
}

/** What the server says the account is, or null with no answer. */
export async function stateOnServer({
	api,
	timed,
}: Pick<SwitchParts, "api" | "timed">): Promise<unknown> {
	try {
		const me = await timed.short((o) => api.platform.me(undefined, o));
		return (me as { protection?: unknown }).protection;
	} catch {
		return null;
	}
}

/** What asking the server to empty the vault came to. Whatever is none of these is thrown. */
type Emptied =
	/** This call emptied it: no turn-on sent before it can land any more. */
	| "empty"
	/** Protection is on, so nothing was emptied. */
	| "is_on"
	/** Nobody can say, now: it may have been emptied, and a turn-on may still land. */
	| "no_answer";

/**
 * Empties the vault while protection is off. A turn-on names the head it was
 * made over by its nonce, and the server takes it for no other (`lockVault`). That
 * head goes with this, and nobody seals with its nonce again, so a turn-on that
 * was sent before and got no answer has landed by then (`is_on`) or never will.
 *
 * Only the server's word that this very call emptied it says so. Hence a key of
 * its own each time, also when it is asked again: for a key it knows the server
 * repeats the old answer and empties nothing.
 */
async function emptyVault({
	api,
	timed,
	newKey,
}: Pick<SwitchParts, "api" | "timed" | "newKey">): Promise<Emptied> {
	try {
		// It waits for a commit at work, which `long` is for.
		await timed.long((o) =>
			api.vault.empty(undefined, {
				...o,
				context: { idempotencyKey: newKey() },
			}),
		);
		return "empty";
	} catch (error) {
		if (isThereAlready(error)) return "is_on";
		const { status = 0, code } = (error ?? {}) as {
			status?: number;
			code?: string;
		};
		const isPassing = status === 429 || status >= 500 || code === RUNNING;
		if (isPassing || gotNoAnswer(error)) return "no_answer";
		throw error;
	}
}

/**
 * Settles a turn-on that was left without an answer, and turns nothing on: the
 * vault is emptied, and when the server says OFF after that, the marker goes. It
 * needs no keys and no password. Also `settled` when the server says that it is
 * on: the marker stays then, for the phone to follow. Anything else is `retry`,
 * and nothing changed here. No run may be under way.
 */
export async function settleOn(
	parts: Pick<SwitchParts, "api" | "timed" | "marker" | "newKey">,
): Promise<Exclude<Settled, "password">> {
	const { marker } = parts;
	const left = await marker.get();
	if (left?.flow !== "on" || left.sent === undefined) return "settled";
	const end = await emptyVault(parts).catch((): Emptied => "no_answer");
	if (end === "is_on") return "settled";
	if (end !== "empty") return "retry";
	const now = await stateOnServer(parts);
	if (now === "OFF") await marker.set(null);
	return now === "OFF" || now === "ON" ? "settled" : "retry";
}

/** A commit refused because the account is where it leads already, or was when it came. */
class Conflict extends Error {}

/**
 * Runs a flow, unless the account is where it leads: an earlier commit whose
 * answer was lost, or another phone's. The marker stays when the commit
 * happened, for the caller to clear once the phone has followed, and when it
 * may have happened unseen.
 *
 * A commit an earlier run left without an answer stays in the marker too. That
 * the account is not there yet proves nothing: the commit may still be on its
 * way or at work. The proof that it never lands is the vault's head: the server
 * takes a commit only for the very one it names, by version and nonce
 * (`lockVault`), so once that is gone or another, and the server says after that
 * where the account is, it is settled. Turning on gets there by emptying the vault
 * (`emptyVault`), before it uploads anything, and `settleOn` by that alone;
 * turning off with `raiseHead`.
 *
 * A failure says `nothingSent` only when no commit was
 * sent, by this run or by one that left its marker, and the server never said
 * that the account is there already.
 */
export async function run(
	parts: SwitchParts,
	flow: Marker["flow"],
	{
		work,
		already = async () => undefined,
		undone,
	}: {
		/** `isLeft`: an earlier run left a commit in this direction without an answer. */
		work: (isLeft: boolean) => Promise<boolean>;
		/** What still has to hold when this run did not see it happen. */
		already?: () => Promise<void>;
		/**
		 * After a commit was sent and did not happen, by this run or an earlier one.
		 * Rejects unless it is proven that it never lands.
		 */
		undone: () => Promise<void>;
	},
): Promise<TurnResult> {
	const goal = flow === "on" ? "ON" : "OFF";
	const { marker } = parts;
	/** An earlier commit may have done it, or the server said so. Until the marker is read nobody knows. */
	let mayBeThere = true;
	/** Whether the server says the account got there; throws with no answer. */
	const isThere = async () => {
		const now = await stateOnServer(parts);
		if (now === null) throw new Stop("offline");
		if (now === goal) {
			mayBeThere = true;
			await already();
		}
		return now === goal;
	};
	try {
		const found = await marker.get();
		mayBeThere = found?.sent !== undefined;
		if (await isThere()) return { ok: true };
		/** The commit an earlier run left in this direction. */
		const sent = found?.flow === flow ? found.sent : undefined;
		const isLeft = sent !== undefined;
		await marker.set({ flow, ...(isLeft && { sent }) });
		try {
			if (await work(isLeft)) return { ok: true };
			// Sent and never answered.
			return (await isThere()) ? { ok: true } : new Stop("offline").result;
		} catch (error) {
			if (!(error instanceof Conflict)) throw error;
			if (await isThere()) return { ok: true };
			throw new Stop("changed");
		}
	} catch (error) {
		// With no answer nobody can say whether a commit that was sent happened.
		const result = resultOf(error);
		const sent = (await marker.get())?.sent;
		const settled =
			!sent ||
			(result.reason !== "offline" &&
				(await undone().then(
					() => true,
					() => false,
				)));
		if (settled) await marker.set(null);
		// A TypeError may also be a mistake of ours: the log tells which step it was.
		if (!(error instanceof Stop))
			parts.host.warn(
				`Turning protection ${flow} stopped: ${result.reason}`,
				(error as Error | null)?.name,
			);
		// Another phone's switch ends this one's session, so that may be why.
		const isSignedOut = (error as { status?: number } | null)?.status === 401;
		return sent || mayBeThere || isSignedOut
			? result
			: { ...result, nothingSent: true };
	}
}

// ── On ────────────────────────────────────────────────────────────────────

/** An answer as a screen gets it, or the refusal's reason. */
type Answer = { value: unknown } | { refused: string };
/** The stable reason where a refusal has one: a budget's come under a general code. */
const reasonOf = (code: string, data: unknown): string => {
	const { reason } = (data ?? {}) as { reason?: unknown };
	return typeof reason === "string" ? reason : code;
};

async function askServer(
	{ api, timed }: SwitchParts,
	{ route, input }: Read,
): Promise<Answer> {
	try {
		const value = await timed.short((o) =>
			callOn(api)(route.split("."), input, { ...o, context: {} }),
		);
		return { value };
	} catch (error) {
		const { status, code, data } = (error ?? {}) as {
			status?: number;
			code?: string;
			data?: unknown;
		};
		if (status === undefined || status === 401 || status === 429) throw error;
		return { refused: reasonOf(code ?? String(status), data) };
	}
}
async function askPhone(
	store: ProtectedStore,
	{ route, input }: Read,
): Promise<Answer> {
	const outcome = await store.read({ route: route.split("."), input });
	return outcome.ok
		? { value: outcome.value }
		: { refused: reasonOf(outcome.error.code, outcome.error.data) };
}
/** A failure is no figure to compare, unless this person is refused it rightly. */
const isFigure = (answer: Answer, { refused }: Read): boolean =>
	!("refused" in answer) || answer.refused === refused;
/**
 * An uploaded picture is an address on the server, which the phone's rows never
 * have: there it reads as no icon. The picture has a record of its own, and the
 * digest over the rows holds its bytes.
 */
const isUploadedIcon = (key: string, value: unknown): boolean =>
	key === "icon" && (value as { kind?: unknown } | null)?.kind === "IMAGE";

function printOf(answer: Answer, { leaveOut = [] }: Read): string {
	const plain = JSON.parse(JSON.stringify(answer), (key, value) =>
		isUploadedIcon(key, value) ? null : value,
	);
	for (const field of leaveOut) delete plain.value?.[field];
	return canonicalJson(plain);
}

/** A table or column of a newer server: this app would leave it behind. */
function requireKnown({ table, row }: { table: string; row: object }) {
	if (!isRecordModel(table)) throw new Stop("app_update", { said: table });
	const { columns } = recordSpec(table);
	if (Object.keys(row).some((column) => !Object.hasOwn(columns, column)))
		throw new Stop("app_update", { said: table });
}

/** Every sealed-class row of an account that is not protected, as the server has it now. */
export async function exported({
	api,
	timed,
}: {
	api: RetrospendClient;
	timed: Timed;
}): Promise<WireRecord[]> {
	const rows: WireRecord[] = [];
	let cursor: string | undefined;
	do {
		const page = await timed((o) =>
			api.protection.exportRows({ cursor, limit: EXPORT_PAGE }, o),
		);
		page.rows.forEach(requireKnown);
		rows.push(...(page.rows as WireRecord[]));
		cursor = page.nextCursor ?? undefined;
	} while (cursor);
	return rows;
}

/** The routes whose answers differ, asked twice: a rate or a shared cost may come in between two answers. */
async function differing(
	parts: SwitchParts,
	store: ProtectedStore,
	reads: readonly Read[],
): Promise<string[]> {
	const wrongOf = async (some: readonly Read[], at: (i: number) => number) => {
		const wrong: Read[] = [];
		for (const [i, read] of some.entries()) {
			report(parts, "verifying", at(i), reads.length);
			const theirs = await askServer(parts, read);
			const mine = await askPhone(store, read);
			if (
				!isFigure(theirs, read) ||
				printOf(theirs, read) !== printOf(mine, read)
			)
				wrong.push(read);
		}
		return wrong;
	};
	const first = await wrongOf(reads, (i) => i);
	if (first.length === 0) return [];
	await store.sync();
	const second = await wrongOf(first, () => reads.length);
	return [...new Set(second.map((read) => read.route))];
}

/**
 * From here on every phone computes the person's days itself, all of them in
 * the zone of their row and never in its own. An account that never said one
 * was read in the server's; it gets this phone's now, before anything is
 * compared. One that has one keeps it.
 */
async function haveZone(parts: OnParts): Promise<void> {
	const { api, timed, host } = parts;
	await host.rows.shared();
	if (host.savedZone()) return;
	await timed
		.short((o) =>
			api.settings.update(
				{ timeZone: namedZone(parts.phoneZone()) },
				{ ...o, context: { idempotencyKey: parts.newKey() } },
			),
		)
		.catch((error: { status?: number } | null) => {
			throw error?.status === 400 ? new Stop("time_zone") : error;
		});
	await host.rows.shared();
	if (!host.savedZone()) throw new Stop("failed", "time_zone");
}

export interface OnParts extends SwitchParts {
	/** The zone this phone is in. */
	phoneZone(): string;
	/**
	 * Whether the keys it holds are of a set that it did not make itself
	 * (crypto's made-set.ts): what is sealed with those may be open to whoever
	 * made them. Asked again right before the first row is sealed; `host.keys`
	 * has to hold back such keys as well.
	 */
	holdsForeignKeys(): boolean;
	/** The account's actions on this phone, where its period begins. No store of the account is open. */
	actions: DurableStore;
}

export function turnOn(given: OnParts): Promise<TurnResult> {
	const parts = patient(given);
	const { api, host } = parts;
	/**
	 * A turn-on was sent, by an earlier run or a try of this one, and nobody knows
	 * the end of it. Until the marker was read nobody knows whether one was.
	 */
	let mayLand = true;

	/** Before anything is uploaded: nothing goes over a turn-on that may still land. */
	async function empty(): Promise<void> {
		const end = await emptyVault(parts);
		if (end === "is_on") throw new Conflict();
		if (end !== "empty") throw new Stop("offline");
		await parts.marker.set({ flow: "on" });
		mayLand = false;
	}

	function requireOwnKeys() {
		if (parts.holdsForeignKeys()) throw new Stop("foreign_keys");
	}

	async function attempt(): Promise<boolean> {
		report(parts, "checking", 0, 1);
		const authKey = secretOf(parts);
		requireOwnKeys();
		if ((await parts.unsent()) > 0) throw new Stop("unsent_changes");
		if (!host.keys()) throw new Stop("failed", "locked");
		await haveZone(parts);

		// Reading writes on the server: months close and values freeze. It
		// happens now, so that nothing moves between the export and the commit.
		const warm = personalReads([], host.now(), host.timeZone());
		for (const [i, read] of warm.entries()) {
			report(parts, "reading", i, warm.length + 1);
			await askServer(parts, read);
		}
		report(parts, "reading", warm.length, warm.length + 1);
		const rows = await exported({ api, timed: parts.timed.short });

		requireOwnKeys();
		let sealed = 0;
		report(parts, "sealing", 0, rows.length);
		const period = newPeriod(host.crypto);
		const copy = await uploadAll(
			{
				...host,
				vault: {
					...host.vault,
					empty,
					async writes(batch) {
						const answer = await host.vault.writes(batch);
						sealed = Math.min(sealed + batch.writes.length, rows.length);
						report(parts, "sealing", sealed, rows.length);
						return answer;
					},
				},
			},
			rows,
			{ period },
		);

		const reads = personalReads(rows, host.now(), host.timeZone());
		const wrong = await differing(parts, copy.store, reads);
		if (wrong.length > 0)
			throw new Stop("figures_differ", { said: wrong.join(" ") });

		const { head, digest } = copy;
		const format = RECORD_SCHEMA_VERSION;
		const isDone = await commit(
			parts,
			"on",
			(options) =>
				api.protection.turnOn({ authKey, format, head, digest }, options),
			() => {
				mayLand = true;
			},
		);
		// It is on either way: a phone that could not write this down is in the
		// period from the first head on.
		if (isDone)
			await beginPeriod(host, parts.actions, { head, period }).catch(
				(error: Error | null) =>
					host.warn("The period was not kept", error?.name),
			);
		return isDone;
	}

	async function work(isLeft: boolean): Promise<boolean> {
		mayLand = isLeft;
		for (let tries = 1; ; tries++)
			try {
				return await attempt();
			} catch (error) {
				// The first look at a month wrote, or another client did; or another
				// phone turns protection on too, and emptied the vault under this one.
				if (resultOf(error).reason !== "changed" || tries === TRIES)
					throw error;
			}
	}
	return run(parts, "on", {
		work,
		// A refusal settles the try it answers, not one that got no answer.
		async undone() {
			if (mayLand) throw new Error("not_settled");
		},
	});
}
