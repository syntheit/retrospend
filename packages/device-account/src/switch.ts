// Turning protection on and off (e2ee-plan-2026-12-24, part 6): the phone's
// side of the two commits. Nothing here changes what the phone believes or
// keeps; the lifecycle does, once a commit is known to have happened.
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
import { whileTurningOff } from "@retrospend/device-server";
import {
	beginPeriod,
	type Confirmed,
	type DurableStore,
	type Issue,
	newPeriod,
	type ProtectedStore,
	uploadAll,
} from "@retrospend/device-sync";
import type { Marker, MarkerStore, StagedMark } from "./durable-part";
import type { AccountHost, Timed } from "./host";
import { namedZone } from "./named-zone";
import { personalReads, type Read } from "./reads";
import type { Progress, TurnOnStep, TurnResult } from "./turn";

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

type Refused = Extract<TurnResult, { ok: false }>;

/** Ends a flow with its result. `detail` is a code or names of tables and routes. */
class Stop extends Error {
	readonly result: Refused;
	constructor(reason: Refused["reason"], detail?: string) {
		super(reason);
		this.result = { ok: false, reason, ...(detail && { detail }) };
	}
}

type Reason = Refused["reason"];
/** What a refused commit means to the person. */
const REFUSALS: Readonly<Record<ProtectionSwitchReason, Reason>> = {
	recovery_missing: "no_recovery_key",
	shared_budget: "shared_budget",
	// `run` looks where the account is first.
	wrong_state: "changed",
	stale: "changed",
	nothing_staged: "changed",
	receipt_mismatch: "changed",
	rows_invalid: "rows_invalid",
	receipts_full: "too_many_switches",
};
/** And a refusal that has a code of its own. `conflict`: another phone uploaded at the same time. */
const CODES: Readonly<Record<string, Reason>> = {
	wrong_password: "password",
	conflict: "changed",
};

/** What a failure means to the person. */
export function resultOf(error: unknown): Refused {
	if (error instanceof Stop) return error.result;
	const { status, code, name, data } = (error ?? {}) as {
		status?: number;
		code?: string;
		name?: string;
		data?: unknown;
	};
	const why = reasonOf(code ?? name ?? "", data);
	const reason = { ...CODES, ...REFUSALS }[why];
	const { rows } = (data ?? {}) as Pick<Refused, "rows">;
	if (reason === "rows_invalid" && rows) return { ok: false, reason, rows };
	if (reason) return new Stop(reason).result;
	return status === undefined && NO_ANSWER.has(code ?? name ?? "")
		? new Stop("offline").result
		: new Stop("failed", why).result;
}
/**
 * How a call that got no answer fails: fetch's own error, device-sync's
 * wrapping of one, and the app's time limit (withTimeout). Anything else
 * without a status is a mistake of ours and must not read as a lost connection.
 */
const NO_ANSWER: ReadonlySet<string> = new Set([
	"TypeError",
	"AbortError",
	"VaultFailure",
	"unavailable",
]);

const EXPORT_PAGE = 1000;
const STAGED_PAGE = 250;
/**
 * Why an issue keeps protection on; null for news. The phone alone can tell that
 * the rows it gives back are the vault's: a record it has no good copy of, or
 * a choice nobody made yet, would be lost with the vault.
 */
const KEEPS_ON: Readonly<Record<Issue["kind"], Reason | null>> = {
	overwritten: null,
	dropped: null,
	refused: "sync_issues",
	held: "sync_issues",
	set_aside: "sync_issues",
	altered: "sync_issues",
	older: "sync_issues",
	forked: "sync_issues",
	missing: "sync_issues",
	check_balance: "sync_issues",
	// A newer app may have made it, which an update can read.
	unreadable: "app_update",
	withheld: "server_incomplete",
};
/** With several, the one the person can do something about here is said first. */
const KEPT_ON_ORDER: readonly Reason[] = [
	"sync_issues",
	"app_update",
	"server_incomplete",
];
/** What of the store's issues keeps protection on, if any does. */
async function keptOnBy(store: ProtectedStore): Promise<Stop | null> {
	const kinds = (await store.issues()).map(({ kind }) => kind);
	for (const reason of KEPT_ON_ORDER) {
		const kind = kinds.find((k) => KEEPS_ON[k] === reason);
		if (kind) return new Stop(reason, kind);
	}
	return null;
}
const TRIES = 3;
const WAIT_MS = 2000;
const FEED_TRIES = 15;

function report(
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
function patient<P extends SwitchParts>(parts: P): P {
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
async function commit(
	parts: SwitchParts,
	flow: Marker["flow"],
	send: (options: {
		signal?: AbortSignal;
		context: { idempotencyKey: string };
	}) => Promise<unknown>,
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
			if (tries >= TRIES) return false;
			await parts.host.sleep(WAIT_MS * tries);
		}
	}
}

/** The commit proves it to the server, so a flow without it stops before it starts. */
function secretOf({ authKey }: SwitchParts): string {
	if (!authKey) throw new Stop("password");
	return authKey;
}

/** What the server says the account is, or null with no answer. */
async function stateOnServer({ api, timed }: SwitchParts): Promise<unknown> {
	try {
		const me = await timed.short((o) => api.platform.me(undefined, o));
		return (me as { protection?: unknown }).protection;
	} catch {
		return null;
	}
}

/** A commit refused because the account is where it leads already, or was when it came. */
class Conflict extends Error {}

/**
 * Runs a flow, unless the account is where it leads: an earlier commit whose
 * answer was lost, or another phone's. The marker stays when the commit
 * happened, for the caller to clear once the phone has followed, and when it
 * may have happened unseen.
 */
async function run(
	parts: SwitchParts,
	flow: Marker["flow"],
	{
		started = async () => ({ flow }),
		work,
		already = async () => undefined,
		undone = async () => undefined,
	}: {
		/** The marker of this run, kept before anything leaves the phone. */
		started?: () => Promise<Marker>;
		work: () => Promise<boolean>;
		/** What still has to hold when this run did not see it happen. */
		already?: () => Promise<void>;
		/** After a commit was sent and did not happen. */
		undone?: () => Promise<void>;
	},
): Promise<TurnResult> {
	const goal = flow === "on" ? "ON" : "OFF";
	const { marker } = parts;
	/** Whether the server says the account got there; throws with no answer. */
	const isThere = async () => {
		const now = await stateOnServer(parts);
		if (now === null) throw new Stop("offline");
		if (now === goal) await already();
		return now === goal;
	};
	try {
		if (await isThere()) return { ok: true };
		await marker.set(await started());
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
		return result;
	}
}

// ── On ────────────────────────────────────────────────────────────────────

/** An answer as a screen gets it, or the refusal's reason. */
type Answer = { value: unknown } | { refused: string };
/** The stable reason where a refusal has one: a budget's come under a general code. */
const reasonOf = (code: string, data: unknown): string =>
	(data as { reason?: string } | undefined)?.reason ?? code;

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
function printOf(answer: Answer, { leaveOut = [] }: Read): string {
	const plain = JSON.parse(JSON.stringify(answer));
	for (const field of leaveOut) delete plain.value?.[field];
	return canonicalJson(plain);
}

/** A table or column of a newer server: this app would leave it behind. */
function requireKnown({ table, row }: { table: string; row: object }) {
	if (!isRecordModel(table)) throw new Stop("app_update", table);
	const { columns } = recordSpec(table);
	if (Object.keys(row).some((column) => !Object.hasOwn(columns, column)))
		throw new Stop("app_update", table);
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

	/** One period for the whole run, and for the one that goes on with it after the app stopped. */
	async function started(): Promise<Marker> {
		period = (await parts.marker.get())?.period ?? newPeriod(host.crypto);
		return { flow: "on", period };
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

		const reads = personalReads(rows, host.now(), host.timeZone());
		const wrong = await differing(parts, copy.store, reads);
		if (wrong.length > 0) throw new Stop("figures_differ", wrong.join(" "));

		const { head, digest } = copy;
		const isDone = await commit(parts, "on", (options) =>
			api.protection.turnOn({ authKey, head, digest }, options),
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
	return run(parts, "on", { started, work });
}

// ── Off ───────────────────────────────────────────────────────────────────

/** Syncs until the phone is known to hold all there is. The feed lags for a moment after a write. */
async function everything(parts: SwitchParts, store: ProtectedStore) {
	for (let tries = 1; ; tries++) {
		const { status } = await store.sync();
		if (status === "ok") return;
		if (status === "locked") throw new Stop("failed", status);
		// The store does not say why it got no answer. When the limit on requests
		// is used up this asks once it is free again, and the next sync gets through.
		const isLost =
			status === "offline" && (await stateOnServer(parts)) === null;
		if (isLost || tries === FEED_TRIES) throw new Stop("offline", status);
		report(parts, "checking", 0, 1);
		await parts.host.sleep(WAIT_MS);
	}
}

export interface OffParts extends SwitchParts {
	store: ProtectedStore;
	/** The account the person started this for (accountScope); its rows leave for no other. */
	scope: string;
	staged: StagedMark;
}

/** What only this phone has would be lost with its store. */
async function requireSent({ unsent }: Pick<OffParts, "unsent">) {
	if ((await unsent()) > 0) throw new Stop("unsent_changes");
}

/** That the server says OFF proves nothing: it has to show that it got this phone's rows. */
async function requireProof(parts: OffParts): Promise<void> {
	const { receipts } = await parts.timed.short((o) =>
		parts.api.protection.state(undefined, o),
	);
	if (!(await parts.store.period.fits(receipts)))
		throw new Stop("server_incomplete");
	await requireSent(parts);
}

/** Over a newer head a commit or a receipt for an older one counts for nothing. Rejects unless the server is known to have it. */
async function raiseHead({ store }: Pick<OffParts, "store">): Promise<void> {
	if (!(await store.period.raiseHead())) throw new Error("not_raised");
}

/**
 * After a commit whose answer never came, on this run or an earlier one.
 * `off`: it happened, and the server shows so. `on`: it did not and never
 * will, or it did and another phone turned protection on again, which this one
 * follows now. Null: nothing of that is known yet, so nothing may change here.
 */
export async function settleOff(parts: OffParts): Promise<"off" | "on" | null> {
	const now = await stateOnServer(parts);
	if (now === null) return null;
	try {
		if (now === "OFF") {
			await requireProof(parts);
			return "off";
		}
		// The commit may still be at work. Over a raised head it is refused; if it
		// was first, there is no vault of this period to raise it in.
		await raiseHead(parts).catch(async (error) => {
			if (!(await startOver(parts))) throw error;
		});
		await dropStaged(parts);
		return "on";
	} catch {
		return null;
	}
}

/** Whether a turn-off was sent and nobody knows yet what became of it. */
const isInDoubt = (marker: Marker | null): boolean =>
	marker?.flow === "off" && marker.sent !== undefined;

/** Goes on in the vault of a later period; false without the proof that this one ended. */
async function startOver({ api, timed, store }: OffParts): Promise<boolean> {
	const { receipts } = await timed.short((o) =>
		api.protection.state(undefined, o),
	);
	return store.period.startOver(receipts);
}

/**
 * A commit of an earlier run that nobody can say the end of comes first: it may
 * land at any time, and starting over would forget that. Answers whether it
 * happened; throws why it cannot be told. This is the one place that insists
 * on it, for the ordinary turn-off: a way out of a vault that can not be read
 * any more settles the doubt by its own commit and does not come through here.
 */
async function settleEarlier(parts: OffParts): Promise<boolean> {
	if (!isInDoubt(await parts.marker.get())) return false;
	const end = await settleOff(parts);
	if (end === "off") return true;
	if (end === null) {
		const now = await stateOnServer(parts);
		if (now === "OFF") await requireProof(parts);
		// It answered, so what is wrong is this vault: its head can not be raised.
		throw (now && (await keptOnBy(parts.store))) || new Stop("offline");
	}
	await parts.marker.set(null);
	return false;
}

export async function turnOff(
	given: OffParts & {
		/** Everything the vault gave this phone (device-sync's confirmedIn). */
		confirmed(): Promise<Confirmed>;
	},
): Promise<TurnResult> {
	const parts = patient(given);
	const { api, timed, store } = parts;

	/**
	 * The vault's rows, when this phone is known to hold them all: pulled up to
	 * the head, with a checksum that fits, no record it has no good copy of and
	 * nothing of its own that is not in them. Anything else keeps protection on.
	 */
	async function allRows(): Promise<Confirmed> {
		const stop = await keptOnBy(store);
		if (stop) throw stop;
		await requireSent(parts);
		// A record was given up and no phone put it back. The one place that says
		// so: a way out has its action here.
		if ((await store.period.owed()).length > 0) throw new Stop("records_lost");
		return parts.confirmed();
	}
	/** The receipt for the rows that were staged. There is none for a head whose rows were not. */
	async function receiptFor({ digest, head }: Confirmed) {
		const now = await allRows();
		if (now.digest !== digest || now.head.version !== head.version)
			throw new Stop("changed");
		const receipt = await store.period.receiptFor(head.version);
		if (!receipt) throw new Stop("changed");
		return receipt;
	}

	async function work(): Promise<boolean> {
		report(parts, "checking", 0, 1);
		const authKey = secretOf(parts);
		await everything(parts, store);
		const all = await allRows();
		const { rows, digest, head } = all;
		// What a run that was cut short left there would be in the digest.
		await stagedGone(parts);
		await parts.staged.set(parts.newKey());
		try {
			// The only time a protected account's own rows leave the phone.
			await whileTurningOff(api, parts.scope, async (sendBack) => {
				for (let i = 0; i < rows.length; i += STAGED_PAGE) {
					report(parts, "reading", i, rows.length);
					await timed.long((o) =>
						sendBack(rows.slice(i, i + STAGED_PAGE), {
							...o,
							context: { idempotencyKey: parts.newKey() },
						}),
					);
				}
			});
			const empty = rows.every(({ table }) => table === "User");
			const receipt = await receiptFor(all);
			return await commit(parts, "off", (options) =>
				api.protection.turnOff(
					{
						authKey,
						head,
						digest,
						...(empty && { nothingToRestore: true }),
						receipt,
					},
					options,
				),
			);
		} catch (error) {
			await dropStaged(parts);
			throw error;
		}
	}
	try {
		secretOf(parts);
		if (await settleEarlier(parts)) return { ok: true };
	} catch (error) {
		// Its marker stays.
		return resultOf(error);
	}
	return run(parts, "off", {
		work,
		async already() {
			secretOf(parts);
			await requireProof(parts);
		},
		undone: () => raiseHead(parts),
	});
}

type StagedParts = Pick<OffParts, "api" | "timed" | "newKey" | "staged">;
const stagedGone = ({ api, timed, newKey }: StagedParts): Promise<unknown> =>
	timed.short((o) =>
		api.protection.dropStagedRows(undefined, {
			...o,
			context: { idempotencyKey: newKey() },
		}),
	);

/** Leaves no plain copy waiting on the server. With no answer it stays noted, for the next time (`dropLeftStaged`). */
async function dropStaged(parts: StagedParts): Promise<void> {
	const run = await parts.staged.get();
	if (run === null) return;
	try {
		await stagedGone(parts);
	} catch {
		return;
	}
	// The answer may have taken its time, and a newer run staged meanwhile.
	if ((await parts.staged.get()) === run) await parts.staged.set(null);
}

/** What an earlier turn-off left there, unless its commit may still need it. */
export async function dropLeftStaged(
	parts: StagedParts & Pick<OffParts, "marker">,
): Promise<void> {
	if (!isInDoubt(await parts.marker.get())) await dropStaged(parts);
}
