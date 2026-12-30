// What reading, writing and syncing share on one opening of the stores: the
// confirmed records, the actions, the database that shows both, and the rules
// for touching them.
//
//   confirmed   the records pulled from the vault
//   view        confirmed plus the pending actions run on top, in order
//
// The database holds the view, over a snapshot of the confirmed rows (rows.ts).
import { rowPrint, toBase64Url } from "@retrospend/crypto";
import { type Batch, type Entry, openActionLog } from "./action-log";
import { asGiven, type Counting, createChecksum, unprovenIn } from "./checksum";
import { isHeldUp, type VaultState } from "./due";
import { type Times, timesAfter } from "./edits";
import { legsAmiss, mendLeg } from "./entry-legs";
import {
	type Held,
	isOpenLoss,
	isUnknown,
	isUnread as isUnreadRecord,
	openHeld,
	writable,
} from "./held";
import { keepInputOf } from "./keep";
import { createLease } from "./lease";
import { asking, EMPTY_PLAN, type Plan, withChanges, wordOf } from "./plan";
import { type Proven, provenBy } from "./proven";
import { headId, isGivenUp, type Payload, recordId } from "./records";
import { openRows } from "./rows";
import { createRunner, newPass, type Pass } from "./runner";
import { isOfServers, knewOf } from "./sealing";
import type { DeviceTx, Host, Issue, Keys, RowChange } from "./types";

/** The keys are gone: also in the middle of a step, which then changes nothing. */
export class Locked extends Error {
	override readonly name = "Locked";
}

export type Core = Awaited<ReturnType<typeof openCore>>;

export async function openCore(host: Host) {
	const p = host.crypto;
	const newName = () => toBase64Url(p.randomBytes(16));
	const lease = createLease(host.actions, newName(), host.now, host.cache);
	await lease.othersWrote();
	const log = await openActionLog(host.actions, host.now, newName);
	const held = await openHeld(lease.cache);
	const rows = await openRows({ ...host, cache: lease.cache }, held, log);
	const listeners = new Set<() => void>();
	/** Uploads known to be stored that this opener did not settle yet. */
	const assumed = new Set<string>();
	/** What is in memory is not what the stores hold. */
	let stale = false;
	/** The last action the view has run, and what the pending ones came to on it. */
	let viewed = 0;
	let onView = newPass();

	/**
	 * Asked for at each use, never held across an await: when a session ends
	 * the key holder zeroes the keys, and nothing may be named or sealed with
	 * what is left of them. What is stored on the phone never needs them.
	 */
	function keys(): Keys {
		const now = host.keys();
		if (!now) throw new Locked();
		return now;
	}
	const idOf = (table: string, rowId: string) =>
		recordId(p, keys(), table, rowId);
	const idOfHead = () => headId(p, keys());
	const head = (): Held | undefined => held.records.get(idOfHead());
	const knownTimes = (id: string) =>
		held.records.get(id)?.p?.times as Times | undefined;

	/** The person is asked about the balance of this account (mend.ts). */
	const isAsked = (id: string) => held.records.get(id)?.p?.check === true;

	const runner = createRunner(host, rows, log, () => keys().userId, {
		idOf,
		timesOf: knownTimes,
		isUnknown: (id) => isUnknown(held.records.get(id)),
		isOpenLoss: (id) => isOpenLoss(held.records.get(id)),
		isAsked,
		hadSeen: (id, versions) =>
			knewOf(p, held.records.get(id), versions) === true,
		loss: () => (!isPartial() ? "none" : isUnread() ? "unread" : "gone"),
	});
	const checksum = createChecksum(p, keys);

	// One step at a time: a handler is asynchronous and the database is one.
	let queue: Promise<unknown> = Promise.resolve();
	function step<T>(work: () => Promise<T>): Promise<T> {
		const mine = queue.then(work);
		queue = mine.catch(() => undefined);
		return mine;
	}

	async function reload() {
		await log.load();
		await held.load();
		await rows.load();
		assumed.clear();
		stale = false;
	}

	/** Actions the server was found to hold since the app started. */
	let sent = 0;
	/** The upload is stored, or was never needed. */
	async function settle(batch: Batch): Promise<void> {
		// What was said of an action before is of an earlier run of it.
		for (const { key, issue } of batch.settles)
			if (!issue && log.issues.has(key)) await log.dropIssue(key);
		sent += await log.settle(batch, host.now());
		// Its undo copies are not in the database.
		if (batch.undo.length > 0) rows.forget();
		else if (rows.isView()) rows.confirmed();
		changed();
	}
	/** The person let go of a pending action. */
	const dropPending = (key: string) =>
		settle({
			id: newName(),
			base: 0,
			local: true,
			wrote: {},
			settles: [{ key }],
			undo: [],
		});
	function changed() {
		for (const listener of listeners) listener();
	}

	/**
	 * The upload in the journal that is known to be settled: it had nothing for
	 * the server, or the newest head the server gave names it. A head this phone
	 * only remembers says nothing: a restore may have taken what it speaks of.
	 */
	function storedBatch(): Batch | undefined {
		const { phone, batches } = log;
		for (const batch of batches.values()) if (batch.local) return batch;
		const phones = held.feed().head?.payload.phones as Payload | undefined;
		return batches.get(String(phones?.[phone()]));
	}

	/**
	 * The stored upload, once all of it is in the held rows: what a restore takes
	 * of it from then on is listed. While they lack any of it, it is not over.
	 */
	function takenIn(): Batch | undefined {
		const batch = storedBatch();
		if (!batch || batch.local) return batch;
		const isIn = Object.entries(batch.wrote).every(
			([id, { version }]) => (held.records.get(id)?.v ?? 0) >= version,
		);
		return held.feed().complete && isIn ? batch : undefined;
	}

	/**
	 * What the server's head counts, also when nobody can read that any more: then
	 * only from an exact copy, one of that very sealing or one the records fit.
	 * Null when nobody here can say.
	 */
	function headAsCounted(): Counting | null {
		const now = head();
		if (!now?.p) return null;
		const counting = { payload: now.p, isServers: isOfServers(now) };
		const isExact =
			!now.bad ||
			counting.isServers ||
			checksum.proves(counting, held.records) !== null;
		return isExact ? counting : null;
	}

	/** The sealing of each record that the server's head vouches for: what may be written into a record as known. Null when it vouches for none. */
	function vouchedNames(): ReadonlyMap<string, string> | null {
		const counting = headAsCounted();
		return counting && checksum.vouched(counting, held.records);
	}

	/** That the held records are the ones the newest head speaks of, while this phone takes that head. */
	function proof(now = head()): Proven | null {
		const given = held.feed().head;
		if (!now?.p || now.bad || given?.version !== now.s) return null;
		return provenBy(checksum, asGiven(given, now), held.records);
	}
	/** What can be said of the held records by the head this phone holds (due.ts). `seen`: the proof, for who has it already. */
	function vaultState(now = head(), seen = proof(now)): VaultState {
		if (!now?.p || now.bad) return "headless";
		if (seen) return "proven";
		if (held.feed().head?.version !== now.s) return "some_missing";
		return checksum.isAll(now.p, held.records) ? "all_there" : "some_missing";
	}
	/** Whether the records are the ones the newest head the server gave speaks of, whatever this phone makes of that head: it may be older than the one it remembers. */
	function isGivenWhole(): boolean {
		const given = held.feed().head;
		return !!given && !!checksum.proves(asGiven(given, head()), held.records);
	}

	/** Reads what another opener added: actions, and other rates. */
	async function catchUp() {
		await log.catchUp();
		if (rows.isPricedOld()) rows.forget();
	}

	/** Whether a change may go on top of this record now. */
	const mayWrite = (record: Held | undefined) =>
		writable(record) && !isHeldUp(record, () => vaultState());
	/** The plan with what an action changed, or why that cannot be sent. */
	const added = (
		plan: Plan,
		changes: readonly RowChange[],
		times: ReadonlyMap<string, Times>,
		{ action, undoes }: Pick<Entry, "action" | "undoes">,
	) =>
		withChanges(
			plan,
			changes,
			idOf,
			held.records,
			mayWrite,
			(id) => times.get(id) ?? {},
			wordOf(action.route, undoes && log.entries.get(undoes.key)?.action.route),
			keepInputOf(action.route, action.input).asks,
		);

	/**
	 * Puts the legs where their entries are (entry-legs.ts), each with a question on
	 * its account; one that can't go or come leaves the question alone. In no journal,
	 * as it follows from the confirmed rows. Answers what there is to send of it. Only
	 * in a vault that is proven: of another one more may be there.
	 */
	async function mendLegs(_proof: Proven, pass: Pass): Promise<Plan> {
		const at = new Date(host.now()).toISOString();
		let plan = EMPTY_PLAN;
		for (const leg of legsAmiss(held.records)) {
			const id = idOf("AssetAccount", String(leg.row.accountId));
			const account = held.records.get(id);
			if (account && !mayWrite(account)) continue;
			const tx = rows.begin();
			await mendLeg(rows.db(), leg);
			const changes = rows.db().changesSince(tx);
			const times = new Map(pass.times);
			for (const change of changes) {
				const record = idOf(change.table, change.id);
				const known = times.get(record) ?? knownTimes(record);
				times.set(record, timesAfter(change, known, at));
			}
			const next = withChanges(
				plan,
				changes,
				idOf,
				held.records,
				mayWrite,
				(record) => times.get(record) ?? {},
				"kept",
			);
			if ("code" in next) rows.rollback(tx);
			else {
				plan = next;
				for (const [record, time] of times) pass.times.set(record, time);
				rows.commit(tx);
			}
			plan = asking(plan, id, account);
		}
		return plan;
	}

	/** Runs the pending actions on top of the confirmed rows: all, or the ones the view lacks. */
	async function ensureView() {
		if (!rows.isView()) {
			rows.confirmed();
			viewed = 0;
			onView = newPass();
			const isAmiss = legsAmiss(held.records).length > 0;
			const proven = isAmiss ? proof() : null;
			if (proven) await mendLegs(proven, onView);
		}
		for (const entry of log.pending()) {
			if (entry.n <= viewed) continue;
			const tx = rows.begin();
			const ran = await runner.run(entry, onView);
			keep(onView, entry.action.key, ran, tx);
			viewed = entry.n;
		}
		rows.viewBuilt();
	}
	/** Takes a run into a pass, or undoes it when it was refused. */
	function keep(
		pass: Pass,
		key: string,
		ran: Awaited<ReturnType<typeof runner.run>>,
		tx: DeviceTx,
	): boolean {
		pass.outcomes.set(key, ran.outcome);
		if (!ran.outcome.ok) {
			rows.rollback(tx);
			return false;
		}
		for (const [id, times] of ran.times) pass.times.set(id, times);
		rows.commit(tx);
		return true;
	}

	const canShow = () => rows.hasShared() && log.rates() !== null;
	/** The rows can be shown, and nobody can say how many are missing: the head cannot be read, or the vault holds a record back. */
	function isUnsure(id = idOfHead()): boolean {
		const withheld = held.problems.get(id)?.kind === "withheld";
		const isLost = isUnreadRecord(held.records.get(id));
		const isHurt = held.feed().complete && (withheld || isLost);
		return (held.feed().partial || isHurt) && canShow();
	}
	/** Whether a row is known to be missing, or may be since nobody vouches for the contents: nobody here can read its record, it was given up, or the head has the mark of that (mend.ts). Not when this phone's good copy is shown and goes back by itself. */
	function isSomeLost(id: string): boolean {
		if (!held.feed().complete) return false;
		if (unprovenIn(held.records.get(id)?.p) !== undefined) return true;
		for (const [record, one] of held.records)
			if (
				record !== id &&
				(isGivenUp(one.p) || (isUnreadRecord(one) && one.fix !== "put_back"))
			)
				return true;
		return false;
	}

	/** The rows can be shown, and a row may be missing among them, or be an older one than the vault has. */
	function isPartial(): boolean {
		// Asked at every run of an action, and its name is a hash.
		const id = idOfHead();
		return isUnsure(id) || (canShow() && isSomeLost(id));
	}
	/** Whether what is missing may still be told: nobody gave it up. */
	function isUnread(): boolean {
		const id = idOfHead();
		if (isUnsure(id)) return true;
		for (const [record, one] of held.records)
			if (record !== id && isOpenLoss(one)) return true;
		return false;
	}

	return {
		host,
		p,
		newName,
		lease,
		log,
		held,
		rows,
		runner,
		checksum,
		keys,
		idOf,
		idOfHead,
		isAsked,
		head,
		step,
		reload,
		assumed,
		isStale: () => stale,
		markStale: () => {
			stale = true;
		},
		storedBatch,
		takenIn,
		catchUp,
		/** Reads what another opener stored since. */
		async upToDate() {
			if (stale || (await lease.othersWrote())) await reload();
			await catchUp();
		},
		proof,
		vaultState,
		isGivenWhole,
		headAsCounted,
		vouchedNames,
		mendLegs,
		ensureView,
		keep,
		/** What the pending actions came to on the view. */
		onView: () => onView,
		/** An action just kept was run on the view. */
		viewRan(n: number) {
			viewed = Math.max(viewed, n);
		},
		issues: (told: (issue: Issue) => Issue): Issue[] => [
			...(log.vault()?.isOther ? log.unsent() : [])
				.filter(({ action }) => !action.job)
				.map(({ action }): Issue => ({ id: action.key, kind: "held", action })),
			...[...held.problems.values()].map(told),
			...log.listed(),
			...log.asides().map(
				({ id, at, rows: lost, ended }): Issue => ({
					id,
					kind: "set_aside",
					at,
					rows: lost,
					...(ended && { ended }),
				}),
			),
		],
		print: (payload: Payload) => rowPrint(p, [], payload),
		/**
		 * Whether the rows can be shown: all were pulled once, and a head was opened.
		 * A vault without one is not an empty account: the feed is behind, or the
		 * server hides it.
		 */
		ready: () => held.feed().complete && !!head()?.p && canShow(),
		isUnsure: () => isUnsure(),
		isPartial,
		isUnread,
		added,
		changed,
		settle,
		dropPending,
		sent: () => sent,
		onChange(listener: () => void) {
			listeners.add(listener);
			return () => void listeners.delete(listener);
		},
	};
}
