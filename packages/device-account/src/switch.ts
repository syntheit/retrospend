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
import {
	isRecordModel,
	recordSpec,
} from "@retrospend/api-contract/protection-inventory";
import type { WireRecord } from "@retrospend/api-contract/protection-rows";
import { canonicalJson } from "@retrospend/crypto";
import {
	type Confirmed,
	type Issue,
	type ProtectedStore,
	uploadAll,
} from "@retrospend/device-sync";
import type { Marker, MarkerStore } from "./durable-part";
import type { AccountHost, Timed } from "./host";
import { personalReads, type Read } from "./reads";
import type { Receipts } from "./receipts";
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

const REASONS: Readonly<Record<string, Refused["reason"]>> = {
	protection_rows_changed: "changed",
	recovery_unavailable: "no_recovery_key",
	wrong_password: "password",
	// Another phone uploaded at the same time.
	conflict: "changed",
};

/** What a failure means to the person. */
export function resultOf(error: unknown): Refused {
	if (error instanceof Stop) return error.result;
	const { status, code, name } = (error ?? {}) as {
		status?: number;
		code?: string;
		name?: string;
	};
	const reason = code && REASONS[code];
	if (reason) return new Stop(reason).result;
	return status === undefined && NO_ANSWER.has(code ?? name ?? "")
		? new Stop("offline").result
		: new Stop("failed", code ?? name).result;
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
/** Issues that say nothing of a record this phone lacks. A refused action counts as unsent. */
const HARMLESS: ReadonlySet<Issue["kind"]> = new Set([
	"refused",
	"overwritten",
	"dropped",
]);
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
			if (code === "conflict") throw new Conflict();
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

/** A commit refused as `conflict`: the account is in the state already, or on turning on, in a budget with someone else. */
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
		work,
		already = async () => undefined,
		undone = async () => undefined,
	}: {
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
		await marker.set({ flow });
		try {
			if (await work()) return { ok: true };
			// Sent and never answered.
			return (await isThere()) ? { ok: true } : new Stop("offline").result;
		} catch (error) {
			if (!(error instanceof Conflict)) throw error;
			if (await isThere()) return { ok: true };
			throw new Stop(flow === "on" ? "shared_budget" : "changed");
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

export function turnOn(given: SwitchParts): Promise<TurnResult> {
	const parts = patient(given);
	const { api, host } = parts;

	async function attempt(): Promise<boolean> {
		report(parts, "checking", 0, 1);
		const authKey = secretOf(parts);
		if ((await parts.unsent()) > 0) throw new Stop("unsent_changes");
		if (!host.keys()) throw new Stop("failed", "locked");
		// The zone the person's days are read in comes with their own row.
		await host.rows.shared();

		// Reading writes on the server: months close and values freeze. It
		// happens now, so that nothing moves between the export and the commit.
		const warm = personalReads([], host.now(), host.timeZone());
		for (const [i, read] of warm.entries()) {
			report(parts, "reading", i, warm.length + 1);
			await askServer(parts, read);
		}
		report(parts, "reading", warm.length, warm.length + 1);
		const rows = await exported(parts);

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
		);

		const reads = personalReads(rows, host.now(), host.timeZone());
		const wrong = await differing(parts, copy.store, reads);
		if (wrong.length > 0) throw new Stop("figures_differ", wrong.join(" "));

		const { head, digest } = copy;
		return commit(parts, "on", (options) =>
			api.protection.turnOn({ authKey, head, digest }, options),
		);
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
	return run(parts, "on", { work });
}

// ── Off ───────────────────────────────────────────────────────────────────

/** Syncs until the phone is known to hold all there is. The feed lags for a moment after a write. */
async function everything(parts: SwitchParts, store: ProtectedStore) {
	for (let tries = 1; ; tries++) {
		const { status } = await store.sync();
		if (status === "ok") return;
		if (status === "locked") throw new Stop("failed", status);
		if (status === "offline" || tries === FEED_TRIES)
			throw new Stop("offline", status);
		report(parts, "checking", 0, 1);
		await parts.host.sleep(WAIT_MS);
	}
}

type SendBack = (
	rows: WireRecord[],
	options: { signal?: AbortSignal; context: { idempotencyKey: string } },
) => Promise<unknown>;

/**
 * Gives opened rows back to the server: the one call that takes a protected
 * account's own rows off the phone, and only while the person turns it off.
 */
const sendBack =
	(api: RetrospendClient): SendBack =>
	(rows, options) =>
		api.protection.stageRows({ rows }, options);

export interface OffParts extends SwitchParts {
	receipts: Receipts;
	/** Stores a batch over the newest head, so a commit or a receipt over an older one counts for nothing. */
	raiseHead(): Promise<void>;
}

/** What only this phone has would be lost with its store. */
async function requireSent({ unsent }: Pick<OffParts, "unsent">) {
	if ((await unsent()) > 0) throw new Stop("unsent_changes");
}

/** That the server says OFF proves nothing: it has to show that it got this phone's rows. */
async function requireProof(
	parts: Pick<OffParts, "receipts" | "unsent">,
): Promise<void> {
	if (!(await parts.receipts.found())) throw new Stop("server_incomplete");
	await requireSent(parts);
}

/**
 * After a commit whose answer never came, on this run or an earlier one.
 * `off`: it happened, and the server shows so. `on`: it did not, and never
 * will. `kept`: the account is not protected on the server, but this phone
 * still has something the server is not known to have. Null: nobody can say yet.
 */
export async function settleOff(
	parts: OffParts,
): Promise<"off" | "on" | "kept" | null> {
	const now = await stateOnServer(parts);
	if (now === null) return null;
	try {
		if (now === "OFF") {
			await requireProof(parts);
			return "off";
		}
		// The commit may still be at work. Over a raised head it is refused; if it
		// was first, there is no vault to raise it in.
		await parts.raiseHead();
		return "on";
	} catch (error) {
		return error instanceof Stop ? "kept" : null;
	}
}

export function turnOff(
	given: OffParts & {
		store: ProtectedStore;
		/** Everything the vault gave this phone (device-sync's confirmedIn). */
		confirmed(): Promise<Confirmed>;
		/** `sendBack`, when the app's client wants to be shown that this is a turn-off. */
		sendBack?: SendBack;
	},
): Promise<TurnResult> {
	const parts = patient(given);
	const { api, timed, store } = parts;
	const send = parts.sendBack ?? sendBack(api);

	async function work(): Promise<boolean> {
		report(parts, "checking", 0, 1);
		const authKey = secretOf(parts);
		await everything(parts, store);
		await requireSent(parts);
		// A record this phone cannot read, or that is missing, would be lost.
		const lost = (await store.issues()).find(({ kind }) => !HARMLESS.has(kind));
		if (lost) throw new Stop("failed", lost.kind);

		const { rows, digest, head } = await parts.confirmed();
		// What a run that was cut short left there would be in the digest.
		await stagedGone(parts);
		try {
			for (let i = 0; i < rows.length; i += STAGED_PAGE) {
				report(parts, "reading", i, rows.length);
				await timed.long((o) =>
					send(rows.slice(i, i + STAGED_PAGE), {
						...o,
						context: { idempotencyKey: parts.newKey() },
					}),
				);
			}
			const empty = rows.every(({ table }) => table === "User");
			const receipt = await parts.receipts.make(head.version);
			return await commit(parts, "off", (options) =>
				api.protection.turnOff(
					{
						authKey,
						head,
						digest,
						...(empty && { nothingToRestore: true }),
						...(receipt && { receipt }),
					},
					options,
				),
			);
		} catch (error) {
			await dropStaged(parts);
			throw error;
		}
	}
	return run(parts, "off", {
		work,
		async already() {
			secretOf(parts);
			await requireProof(parts);
		},
		undone: () => parts.raiseHead(),
	});
}

type StagedParts = Pick<SwitchParts, "api" | "timed" | "newKey">;
const stagedGone = ({ api, timed, newKey }: StagedParts): Promise<unknown> =>
	timed.short((o) =>
		api.protection.dropStagedRows(undefined, {
			...o,
			context: { idempotencyKey: newKey() },
		}),
	);

/** Leaves no plain copy waiting on the server. With no answer it goes by itself within a day. */
export async function dropStaged(parts: StagedParts): Promise<void> {
	await stagedGone(parts).catch(() => undefined);
}
