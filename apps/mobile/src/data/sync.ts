import type { Outbox, OutboxEntry } from "./outbox";
import {
	heldBy,
	isChainedTo,
	isUnresolved,
	PARKED_CATEGORY,
	PARKED_CHAIN_LOST,
	waitsForBudgetWrites,
	waitsForUnreadable,
} from "./outbox-chain";
import { ValueDamaged } from "./store";

// The sync seam. The engine sends outbox entries in order through a `send`
// function the screens provide (a v1 call for that entity). Full sync (delta
// pulls with tombstones, conflict resolution UI) builds on this later.

export type SendResult =
	/**
	 * `version` is the row's `updatedAt` from the answer (null for a delete);
	 * it is written into the entries chained after this one. For a recurring
	 * confirm or skip it is the answer's `templateUpdatedAt` (see `templateAck`).
	 */
	| {
			status: "sent";
			version?: string | null;
			/** A confirm's booked expense, which `version` (the template's) does not name. */
			expenseVersion?: string;
			/** Row ids the booking holds that the server did not write: the ack drops them from what the compare holds. */
			unwritten?: readonly string[];
	  }
	/**
	 * Nothing to send any more: the server already has the write, or the row
	 * moved under a poster's plan. It leaves with no ack and no Sync issue.
	 */
	| { status: "retired" }
	/**
	 * Not yet (a recurring period that is not due). The entry stays pending, and
	 * for the rest of this run it and the later entries for its row are held;
	 * other rows go on. Never parked, never counted as a failure.
	 */
	| { status: "later" }
	/**
	 * The server refused it, or holds a newer version. Parked, not retried.
	 * `http` is the status it answered with, when it answered.
	 */
	| {
			status: "conflict";
			reason: string;
			http?: number;
			/** A budget movement refused for its cap: what the source envelope held. */
			availableMinor?: number;
	  }
	/**
	 * No network or a server error: keep the entry and stop, to keep order.
	 * `kind` says which; without it the try counts as a network failure.
	 * `after`: the server said in how many seconds to come back.
	 */
	| {
			status: "retry";
			reason: string;
			kind?: "network" | "server";
			after?: number;
	  };

/**
 * The stamp a recurring confirm or skip answer names (contract 1.10.0
 * `templateUpdatedAt`): a timestamp string on skip, nullable on confirm (null
 * for recurring income). A null leaves the chain without a stamp, so its
 * dependents park.
 */
export interface TemplateAnswer {
	templateUpdatedAt: string | null;
}

/** A confirm or skip the server took: the next entry for the template takes this stamp. */
export const templateAck = (answer: TemplateAnswer): SendResult => ({
	status: "sent",
	version: answer.templateUpdatedAt,
});

export type Sender = (entry: OutboxEntry) => Promise<SendResult>;

export interface FlushReport {
	sent: number;
	conflicts: number;
	/** Entries that left without an ack (see `retired` in SendResult). */
	retired: number;
	/** Entries answered "not yet" this run. */
	later: number;
	/** True when a retryable failure stopped the run. */
	stopped: boolean;
	/** The seconds the server asked for before the next try, when that is what stopped it. */
	after?: number;
}

export interface FlushOptions {
	/**
	 * `DeviceEngine.pullsBegun`, read as each answer arrives. Required wherever
	 * an engine exists: without it an acked device write is never retired by a
	 * pull of this run (see Ack.pull).
	 */
	pullsBegun?: () => number;
}

/**
 * The next entry to send: the first that is not parked and has no earlier
 * entry for the same row. A parked entry holds everything behind it for its
 * row; an unsent one does too, until it is sent or parked. `held` names the
 * rows answered "not yet" in this run: nothing for them is sent again.
 * An entry that waits for another across rows (`chainOn`: it names a category
 * the server has not been told of) is not sent while that entry is still to
 * go; one that waits for a parked entry is picked so the flush can park it.
 * One that waits for an entry that cannot be read is held as it is.
 * A budget movement is not sent while any write that moves the budget is ahead
 * of it, parked or not (`waitsForBudgetWrites`).
 */
function nextToSend(
	entries: readonly OutboxEntry[],
	held: ReadonlySet<string>,
): OutboxEntry | undefined {
	return entries.find(
		(e, i) =>
			e.state !== "conflict" &&
			!held.has(e.targetId) &&
			!heldBy(e, entries).open &&
			!waitsForUnreadable(e, entries) &&
			!entries.slice(0, i).some((before) => before.targetId === e.targetId) &&
			!waitsForBudgetWrites(e, entries.slice(0, i)),
	);
}

/** How many of `entries` a flush hands to the server, when the server takes each one. */
export function toBeSent(entries: readonly OutboxEntry[]): number {
	// One parked for a category that is no longer parked goes back in line.
	let left = entries.map((e) =>
		e.state === "conflict" &&
		e.lastError === PARKED_CATEGORY &&
		!heldBy(e, entries).parked
			? { ...e, state: "pending" as const }
			: e,
	);
	let count = 0;
	for (;;) {
		const entry = nextToSend(left, new Set());
		if (!entry) return count;
		if (isUnresolved(entry.baseVersion) || heldBy(entry, left).parked) {
			left = left.map((e) =>
				e === entry ? { ...e, state: "conflict" as const } : e,
			);
			continue;
		}
		count += 1;
		// What was chained after it takes its version; a delete has none to give.
		left = left
			.filter((e) => e !== entry)
			.map((e) =>
				isChainedTo(e, entry.clientId) && entry.kind !== "delete"
					? { ...e, baseVersion: "sent" }
					: e,
			);
	}
}

/**
 * Sends the entries in order. Before each send it reads the list again (not
 * once up front): the ack just before may have written a version into the
 * next entry, and the one sent must carry it. Reads `all()`, because
 * `pending()` hides the parked entries the hold rule needs.
 */
export async function flushOutbox(
	outbox: Outbox,
	send: Sender,
	options: FlushOptions = {},
): Promise<FlushReport> {
	const report: FlushReport = {
		sent: 0,
		conflicts: 0,
		retired: 0,
		later: 0,
		stopped: false,
	};
	// Rows answered "not yet", or whose entry cannot be written: held for this run only, never stored.
	const held = new Set<string>();
	/** Notes a step in the outbox. False when the entry's row cannot be written: it is held, and the others go on. */
	const note = async (entry: OutboxEntry, write: Promise<void>) => {
		try {
			await write;
			return true;
		} catch (error) {
			if (!(error instanceof ValueDamaged)) throw error;
			held.add(entry.targetId);
			return false;
		}
	};
	// Entries put back in line this run: once each, so no rule can loop the run.
	const healed = new Set<string>();
	for (;;) {
		// An entry parked for its category, none of whose categories is parked
		// any more (it was sent, taken back or put back in line while this entry
		// was being parked, or a restart cut the put-back short), goes back in
		// line: nothing else ever would, and it has no Try again of its own.
		const all = await outbox.all();
		const stranded = all.find(
			(e) =>
				e.state === "conflict" &&
				e.lastError === PARKED_CATEGORY &&
				!healed.has(e.clientId) &&
				!heldBy(e, all).parked,
		);
		if (stranded) {
			healed.add(stranded.clientId);
			await note(stranded, outbox.requeue(stranded.clientId));
			continue;
		}
		const entry = nextToSend(all, held);
		if (!entry) return report;
		// Nothing earlier for its row is left, so a stamp still naming an entry
		// belongs to one that ended without an ack: never sent with it.
		if (isUnresolved(entry.baseVersion)) {
			if (
				await note(
					entry,
					outbox.markConflict(entry.clientId, PARKED_CHAIN_LOST),
				)
			)
				report.conflicts += 1;
			continue;
		}
		// The category entry it names is parked: it parks with it, never sent
		// ahead of it (it could be refused, or filed under a different category).
		if (heldBy(entry, await outbox.all()).parked) {
			if (
				await note(entry, outbox.markConflict(entry.clientId, PARKED_CATEGORY))
			)
				report.conflicts += 1;
			continue;
		}
		let result: SendResult;
		// A send that cannot be counted never leaves.
		if (!(await note(entry, outbox.markSending(entry.clientId)))) continue;
		try {
			result = await send(entry);
		} catch (error) {
			result = { status: "retry", reason: String(error) };
		}
		if (result.status === "sent") {
			// Not noted, it goes again in a later run under the same key, which replays the answer.
			const noted = await note(
				entry,
				outbox.markSent(entry.clientId, {
					version: result.version,
					expenseVersion: result.expenseVersion,
					unwritten: result.unwritten,
					pull: options.pullsBegun?.(),
				}),
			);
			if (noted) report.sent += 1;
		} else if (result.status === "retired") {
			if (await note(entry, outbox.dropRetired(entry.clientId)))
				report.retired += 1;
		} else if (result.status === "later") {
			await note(entry, outbox.markLater(entry.clientId));
			held.add(entry.targetId);
			report.later += 1;
		} else if (result.status === "conflict") {
			const parked =
				result.availableMinor === undefined
					? outbox.markConflict(entry.clientId, result.reason)
					: outbox.markConflict(entry.clientId, result.reason, {
							availableMinor: result.availableMinor,
						});
			if (await note(entry, parked)) report.conflicts += 1;
		} else {
			await note(
				entry,
				outbox.markFailed(entry.clientId, result.reason, result.kind),
			);
			report.stopped = true;
			if (result.after !== undefined) report.after = result.after;
			return report;
		}
	}
}
