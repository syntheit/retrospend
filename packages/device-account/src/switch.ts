// Turning protection on, and what both switches share (e2ee-plan-2026-12-24,
// part 6); turning it off is turn-off.ts. Nothing here changes what the phone
// believes or keeps; the lifecycle does, once a commit is known to have happened.
//
// On, while the account is still plain: read everything the way the server
// answers it, seal every row, upload them, read them back into a fresh store,
// and hold the server's own code over that copy against the server's answers.
// Only then the commit, which checks that nothing moved. Everything before it
// can stop at any point and leaves the account as it was; the sealed copy it
// leaves in the vault is what the next try goes on from.
import { callOn, type RetrospendClient } from "@retrospend/api-client";
import type { ProtectionSwitchReason } from "@retrospend/api-contract/errors";
import {
	isRecordModel,
	recordSpec,
} from "@retrospend/api-contract/protection-inventory";
import type { WireRecord } from "@retrospend/api-contract/protection-rows";
import { canonicalJson } from "@retrospend/crypto";
import {
	beginPeriod,
	type DurableStore,
	moveHead,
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

/** What a refused commit means to the person. */
const REFUSALS: Readonly<Record<ProtectionSwitchReason, Reason>> = {
	recovery_missing: "no_recovery_key",
	shared_budget: "shared_budget",
	import_waiting: "import_waiting",
	// `run` looks where the account is first.
	wrong_state: "changed",
	stale: "changed",
	nothing_staged: "changed",
	receipt_mismatch: "changed",
	rows_invalid: "rows_invalid",
	receipts_full: "too_many_switches",
	// No row of a vault comes to this: a vault holds less.
	rows_full: "failed",
};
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

/** Sends a commit until it is answered, always under one key. False: it may or may not have happened. */
export async function commit(
	parts: SwitchParts,
	of: Pick<Marker, "flow" | "salt"> & { head: number },
	send: (options: {
		signal?: AbortSignal;
		context: { idempotencyKey: string };
	}) => Promise<unknown>,
	/** A try got no answer: it may land later, whatever the next one is told. */
	onLost: (left: Marker) => void = () => undefined,
): Promise<boolean> {
	report(parts, "finishing", 0, 1);
	const idempotencyKey = parts.newKey();
	const left: Marker = { ...of, sent: idempotencyKey };
	await parts.marker.set(left);
	let running = 0;
	for (let tries = 1; ; tries++) {
		try {
			await parts.timed.long((o) =>
				send({ ...o, context: { idempotencyKey } }),
			);
			return true;
		} catch (error) {
			const { status, code, data } = (error ?? {}) as {
				status?: number;
				code?: string;
				data?: unknown;
			};
			if (code === RUNNING) {
				if (++running === RUNNING_TRIES) return false;
				tries--;
				await parts.host.sleep(WAIT_MS);
				continue;
			}
			if (reasonOf(code ?? "", data) === "wrong_state") throw new Conflict();
			if (status !== undefined && status < 500) throw error;
			onLost(left);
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

/** What a marker says of the commit that was sent. */
const commitIn = ({ sent, head, salt }: Marker) =>
	sent !== undefined && { sent, head, ...(salt !== undefined && { salt }) };

/** The salt of the account's key set now; null when it has none, undefined when the server names none. Throws without an answer. */
async function saltNow({
	api,
	timed,
}: Pick<SwitchParts, "api" | "timed">): Promise<string | null | undefined> {
	try {
		const set = await timed.short((o) => api.protection.keys(undefined, o));
		return (set as Partial<typeof set>).kdf?.salt;
	} catch (error) {
		const { status, code } = (error ?? {}) as {
			status?: number;
			code?: string;
		};
		if (status === 404 && code === "not_found") return null;
		throw error;
	}
}

/**
 * Whether the key set a turn-on proved itself to is gone or was replaced. Then
 * it can never land: the server compares its sign-in secret under the lock of
 * the credential (`requireSameSecret`), and whoever removes or replaces a set
 * takes that lock first, writes another hash and is refused while protection is
 * on. A password changed elsewhere does the same.
 */
async function isSetGone(
	parts: Pick<SwitchParts, "api" | "timed">,
	{ salt }: Marker,
): Promise<boolean> {
	const now = await saltNow(parts);
	return now === null || (!!now && salt !== undefined && now !== salt);
}

/**
 * Settles a turn-on that was left without an answer, and turns nothing on: once
 * nothing of it can land any more, and the server says OFF after that, the marker
 * goes. Also `settled` when the server says it happened: the marker stays then,
 * for the phone to follow. No run may be under way.
 */
export async function settleOn(
	parts: Pick<SwitchParts, "api" | "timed" | "marker"> & {
		host: Pick<AccountHost, "crypto" | "keys" | "sleep" | "vault">;
	},
): Promise<Settled> {
	const { host, marker } = parts;
	try {
		const left = await marker.get();
		if (left?.flow !== "on" || left.sent === undefined) return "settled";
		const before = await stateOnServer(parts);
		if (before === "ON") return "settled";
		if (before !== "OFF") return "retry";
		if (!(await isSetGone(parts, left))) {
			if (!host.keys()) return "password";
			await moveHead(host, left.head);
		}
		const after = await stateOnServer(parts);
		if (after !== "OFF" && after !== "ON") return "retry";
		if (after === "OFF") await marker.set(null);
		return "settled";
	} catch (error) {
		const { status = 0 } = (error ?? {}) as { status?: number };
		const isPassing = gotNoAnswer(error) || status === 429 || status >= 500;
		return isPassing ? "retry" : "password";
	}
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
 * takes a commit only for the very version it names (`lockVault`), so once the
 * head is another and the server says after that where the account is, it is
 * settled. Turning on gets there with its upload, turning off with `raiseHead`,
 * and `settleOn` without either. The other proof is `isSetGone`.
 *
 * A failure says `nothingSent` only when no commit was
 * sent, by this run or by one that left its marker, and the server never said
 * that the account is there already.
 */
export async function run(
	parts: SwitchParts,
	flow: Marker["flow"],
	{
		started = async () => ({ flow }),
		work,
		already = async () => undefined,
		undone,
	}: {
		/** The marker of this run, kept before anything leaves the phone. */
		started?: () => Promise<Marker>;
		work: () => Promise<boolean>;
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
	/** The marker an earlier run left, and its commit in this direction. */
	let found: Marker | null = null;
	const earlierOf = (m: Marker | null) => m?.flow === flow && commitIn(m);
	try {
		found = await marker.get();
		mayBeThere = found?.sent !== undefined;
		if (await isThere()) return { ok: true };
		await marker.set({ ...(await started()), ...earlierOf(found) });
		try {
			if (await work()) return { ok: true };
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
		const isEarlier = sent !== undefined && sent === found?.sent;
		const settled =
			!sent ||
			(result.reason !== "offline" &&
				(await undone().then(
					() => true,
					() => false,
				)));
		if (settled) await marker.set(null);
		// The run is over, and its period with it.
		else if (found && isEarlier)
			await marker.set({ flow: found.flow, ...commitIn(found) });
		// A TypeError may also be a mistake of ours: the log tells which step it was.
		if (!(error instanceof Stop))
			parts.host.warn(
				`Turning protection ${flow} stopped: ${result.reason}`,
				(error as Error | null)?.name,
			);
		return sent || mayBeThere ? result : { ...result, nothingSent: true };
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

async function exported({ api, timed }: SwitchParts): Promise<WireRecord[]> {
	const rows: WireRecord[] = [];
	let cursor: string | undefined;
	do {
		const page = await timed.short((o) =>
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
	let period = "";
	/** The commit that was left without an answer, by an earlier run or a try of this one, until it is settled. */
	let earlier: Marker | null = null;

	/** One period for the whole run, and for the one that goes on with it after the app stopped. */
	async function started(): Promise<Marker> {
		const found = await parts.marker.get();
		if (found?.flow === "on" && found.sent) earlier = found;
		period = found?.period ?? newPeriod(host.crypto);
		return { flow: "on", period };
	}

	/** After an upload that ends at `head`: an earlier commit has landed by now, or never will (`run`). */
	async function settleEarlier(head: number): Promise<void> {
		if (!earlier) return;
		// A lower one is of a vault made since: that took a switch, which ends every
		// other session, the one that commit was sent with too.
		if (head === earlier.head && !(await isSetGone(parts, earlier)))
			throw new Stop("changed");
		const now = await stateOnServer(parts);
		// `run` asks once more, and says so when there is no answer.
		if (now !== "OFF") throw new Conflict();
		await parts.marker.set({ flow: "on", period });
		earlier = null;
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
		// After the password was proved: a set that replaced that one since only
		// leaves more in doubt.
		const salt = (await saltNow(parts)) ?? undefined;
		await haveZone(parts);

		// Reading writes on the server: months close and values freeze. It
		// happens now, so that nothing moves between the export and the commit.
		const warm = personalReads([], host.now(), host.timeZone());
		for (const [i, read] of warm.entries()) {
			report(parts, "reading", i, warm.length + 1);
			await askServer(parts, read);
		}
		report(parts, "reading", warm.length, warm.length + 1);
		const rows = await exported(parts);

		requireOwnKeys();
		let sealed = 0;
		report(parts, "sealing", 0, rows.length);
		const copy = await uploadAll(
			{
				...host,
				vault: {
					...host.vault,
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

		await settleEarlier(copy.head.version);

		const reads = personalReads(rows, host.now(), host.timeZone());
		const wrong = await differing(parts, copy.store, reads);
		if (wrong.length > 0)
			throw new Stop("figures_differ", { said: wrong.join(" ") });

		const { head, digest } = copy;
		const of = { flow: "on", head: head.version, salt } as const;
		const isDone = await commit(
			parts,
			of,
			(options) => api.protection.turnOn({ authKey, head, digest }, options),
			(left) => {
				earlier = left;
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

	async function work(): Promise<boolean> {
		for (let tries = 1; ; tries++)
			try {
				return await attempt();
			} catch (error) {
				// The first look at a month wrote, or another client did.
				if (resultOf(error).reason !== "changed" || tries === TRIES)
					throw error;
			}
	}
	return run(parts, "on", {
		started,
		work,
		// A refusal settles the try it answers, not one that got no answer.
		async undone() {
			if (earlier) throw new Error("not_settled");
		},
	});
}
