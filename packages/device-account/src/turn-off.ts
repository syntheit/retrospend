// Turning protection off: every row goes back to the server in one commit
// (switch.ts has what this shares with turning on).
import type { WireRecord } from "@retrospend/api-contract/protection-rows";
import { whileTurningOff } from "@retrospend/device-server";
import {
	type Accepted,
	type Confirmed,
	digestOf,
	type Issue,
	type ProtectedStore,
	type Receipt,
} from "@retrospend/device-sync";
import type { Marker, StagedMark } from "./durable-part";
import {
	commit,
	patient,
	type Reason,
	report,
	resultOf,
	run,
	Stop,
	type SwitchParts,
	secretOf,
	stateOnServer,
	WAIT_MS,
} from "./switch";
import type { TurnResult } from "./turn";
import { withoutUnshownPictures } from "./without-lost";

const STAGED_PAGE = 250;
/** The server's proxy takes 12 MB of a body and drops the rest; pictures are the only rows that get near it. */
const STAGED_PAGE_CHARS = 8_000_000;
const FEED_TRIES = 15;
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
/** Whether nobody can settle an issue on this phone. */
const isForGood = (issue: Issue): boolean =>
	"discarding" in issue && issue.discarding === "refused";
const isNewer = (issue: Issue): boolean =>
	"why" in issue && issue.why === "newer_app";

/**
 * What of the store's issues keeps protection on, if any does. When nobody can
 * settle any of them, and no update of the app can either, going on without
 * those records is all that is left, and the stop says so (`without`).
 */
export async function keptOnBy({
	store,
	isAppCurrent,
}: Pick<OffParts, "store" | "isAppCurrent">): Promise<Stop | null> {
	const open = (await store.issues()).filter(({ kind }) => KEEPS_ON[kind]);
	for (const reason of KEPT_ON_ORDER) {
		const issue = open.find(({ kind }) => KEEPS_ON[kind] === reason);
		if (!issue) continue;
		const without =
			open.every(isForGood) && (!open.some(isNewer) || (await isAppCurrent()));
		return new Stop(reason, issue.kind, without);
	}
	return null;
}

/** Syncs until the phone is known to hold all there is. The feed lags for a moment after a write. */
export async function everything(parts: OffParts) {
	const { store } = parts;
	for (let tries = 1; ; tries++) {
		const { status } = await store.sync();
		// Full: all of the vault is here. What this phone could not send is asked for next.
		if (status === "ok" || status === "full") return;
		// Under a head nobody can read it never is; its issue says why.
		if (status === "syncing" && (await store.isUnsure()))
			if (await keptOnBy(parts)) return;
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
	/** Whether this app is not older than the server: then a form it does not know is no newer app's work that an update could read. */
	isAppCurrent(): Promise<boolean>;
}

/** What only this phone has would be lost with its store. */
async function requireSent({ unsent }: Pick<OffParts, "unsent">) {
	if ((await unsent()) > 0) throw new Stop("unsent_changes");
}

/** That the server says OFF proves nothing: it has to show that it got this phone's rows. */
async function requireProof(parts: OffParts, how?: Accepted): Promise<void> {
	const { receipts } = await parts.timed.short((o) =>
		parts.api.protection.state(undefined, o),
	);
	if (!(await parts.store.period.fits(receipts, how)))
		throw new Stop("server_incomplete");
	if (!how?.without) await requireSent(parts);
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
		throw (now && (await keptOnBy(parts))) || new Stop("offline");
	}
	await parts.marker.set(null);
	return false;
}

/** The rows in the pages they are sent in, each with how many went before it. */
function* pagesOf(
	rows: readonly WireRecord[],
): Generator<[done: number, page: WireRecord[]]> {
	let page: WireRecord[] = [];
	let chars = 0;
	let done = 0;
	for (const row of rows) {
		const size = JSON.stringify(row).length;
		const isFull =
			page.length === STAGED_PAGE || chars + size > STAGED_PAGE_CHARS;
		if (isFull && page.length > 0) {
			yield [done, page];
			done += page.length;
			[page, chars] = [[], 0];
		}
		page.push(row);
		chars += size;
	}
	if (page.length > 0) yield [done, page];
}

/** What goes back to the server, and the receipt that says what it is. */
export interface Source {
	/**
	 * The rows, or a stop when they may not go. Asked once more right before the
	 * commit. `nothingToRestore`: the account really has none but its settings.
	 */
	take(): Promise<Confirmed & { nothingToRestore?: true }>;
	receipt(head: number): Promise<Receipt | null>;
	/** What the person said yes to. */
	how?: Accepted;
}

export async function turnOff(
	given: OffParts & {
		/** Everything the vault gave this phone (device-sync's confirmedIn). */
		confirmed(): Promise<Confirmed>;
	},
): Promise<TurnResult> {
	const parts = patient(given);
	const { store } = parts;
	return handBack(parts, {
		/**
		 * The vault's rows, when this phone is known to hold them all: pulled up to
		 * the head, with a checksum that fits, no record it has no good copy of and
		 * nothing of its own that is not in them. Anything else keeps protection on.
		 */
		async take() {
			const stop = await keptOnBy(parts);
			if (stop) throw stop;
			await requireSent(parts);
			// A record was given up and no phone put it back. The one place that says
			// so: a way out has its action here.
			if ((await store.period.owed()).length > 0)
				throw new Stop("records_lost", undefined, true);
			const all = await parts.confirmed();
			const rows = withoutUnshownPictures(all.rows);
			const digest =
				rows.length === all.rows.length
					? all.digest
					: digestOf(parts.host.crypto, rows);
			const isEmpty = rows.every(({ table }) => table === "User");
			return {
				rows,
				digest,
				head: all.head,
				...(isEmpty && { nothingToRestore: true }),
			};
		},
		receipt: (head) => store.period.receiptFor(head),
	});
}

/** Stages the rows, and commits them with their receipt. */
export async function handBack(
	parts: OffParts,
	{ take, receipt, how }: Source,
): Promise<TurnResult> {
	const { api, timed } = parts;

	/** The receipt for the rows that were staged. There is none for a head whose rows were not. */
	async function receiptFor({ digest, head }: Confirmed) {
		const now = await take();
		if (now.digest !== digest || now.head.version !== head.version)
			throw new Stop("changed");
		const made = await receipt(head.version);
		if (!made) throw new Stop("changed");
		return made;
	}

	async function work(): Promise<boolean> {
		report(parts, "checking", 0, 1);
		const authKey = secretOf(parts);
		await everything(parts);
		const all = await take();
		const { rows, digest, head, nothingToRestore } = all;
		// What a run that was cut short left there would be in the digest.
		await stagedGone(parts);
		await parts.staged.set(parts.newKey());
		try {
			// The only time a protected account's own rows leave the phone.
			await whileTurningOff(api, parts.scope, async (sendBack) => {
				for (const [done, page] of pagesOf(rows)) {
					report(parts, "reading", done, rows.length);
					await timed.long((o) =>
						sendBack(page, {
							...o,
							context: { idempotencyKey: parts.newKey() },
						}),
					);
				}
			});
			const made = await receiptFor(all);
			return await commit(parts, "off", (options) =>
				api.protection.turnOff(
					{
						authKey,
						head,
						digest,
						...(nothingToRestore && { nothingToRestore }),
						receipt: made,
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
		// Without the lost records its own commit settles that: a vault that can not
		// be read any more has no other end.
		if (!how?.without && (await settleEarlier(parts))) return { ok: true };
	} catch (error) {
		// Its marker stays.
		return resultOf(error);
	}
	return run(parts, "off", {
		work,
		async already() {
			secretOf(parts);
			// Said of a turn-off this phone sent. Of another one's the person is
			// told first: this phone may have what that one lacked.
			const isOwn = (await parts.marker.get())?.sent !== undefined;
			await requireProof(parts, isOwn ? how : undefined);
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
