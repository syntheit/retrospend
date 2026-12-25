// Turning protection off: every row goes back to the server in one commit
// (switch.ts has what this shares with turning on).
import { whileTurningOff } from "@retrospend/device-server";
import type { Confirmed, Issue, ProtectedStore } from "@retrospend/device-sync";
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

const STAGED_PAGE = 250;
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
/** What of the store's issues keeps protection on, if any does. */
async function keptOnBy(store: ProtectedStore): Promise<Stop | null> {
	const kinds = (await store.issues()).map(({ kind }) => kind);
	for (const reason of KEPT_ON_ORDER) {
		const kind = kinds.find((k) => KEEPS_ON[k] === reason);
		if (kind) return new Stop(reason, kind);
	}
	return null;
}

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
