// What the phone sends next: the pending actions run again over the confirmed
// rows, as many as fit in one upload, whole and in order, and a head record on
// the version the server has, so an upload made over old rows is refused as a
// whole. The head names the last upload each phone got in, and carries a
// checksum of every record.
import { isRecordModel } from "@retrospend/api-contract/protection-inventory";
import type { WireRow } from "@retrospend/api-contract/protection-rows";
import { type KnownUploads, sealedSize } from "@retrospend/crypto";
import type { Batch, Entry, Settled } from "./action-log";
import type { Sealed } from "./checksum";
import type { Core } from "./core";
import { countsAfter, isNews } from "./counts";
import { isDue } from "./due";
import { legsAmiss } from "./entry-legs";
import { type Held, isApart, writable } from "./held";
import { isKeep, isUndoKeep, type KeepInput } from "./keep";
import { markOf, mendedPayload } from "./mend";
import { createNaming } from "./naming";
import { labelOf, periodIn } from "./period";
import { EMPTY_PLAN, fits, type Plan, planned } from "./plan";
import { type Proven, type Vouched, vouchedIn } from "./proven";
import { type Payload, rowIdOf, sealHead, sealOf, sealWrite } from "./records";
import { newPass, type Pass, type Ran } from "./runner";
import { type Decided, seenAfter } from "./sealing";
import type { Refusal } from "./types";

/** For the size of a head. */
const SOME = { writer: "x".repeat(11), count: Number.MAX_SAFE_INTEGER };

export const TOO_LARGE: Refusal = { code: "too_large", status: 413 };

export interface Upload {
	/** Its name in the journal; none for a head made again (mend.ts), which is in none. */
	id?: string;
	writes: ReturnType<typeof sealWrite>[];
}
/** What a run of the pending actions came to. */
interface Gathered {
	plan: Plan;
	settles: Settled[];
}

export function createPrepare(core: Core) {
	const { host, p, log, held, rows, runner, checksum, keys, idOfHead } = core;
	const { nextCount } = createNaming(core);

	/**
	 * What this phone may say it knew. After a restore that includes uploads the
	 * server lost: another phone would vouch for their rows, so it is said once
	 * the person has decided about each of them, and nothing is on its way back. And
	 * only in a vault that is proven: of another one this phone may be told that it
	 * has them, and not that it lacks their rows.
	 */
	function passedOn(proof: Vouched | null): KnownUploads {
		const isOpen =
			!proof ||
			log.asides().length > 0 ||
			log.pending().some(({ action }) => isKeep(action.route)) ||
			[...held.records.values()].some(isApart);
		return isOpen ? {} : (held.feed().knows ?? {});
	}
	/** The period this phone writes in. One without it writes nothing: a made-up one would call every record of the vault another one's. */
	function periodNow(): string {
		const period = periodIn(core.head()?.p) ?? log.vault()?.period;
		if (period === undefined) throw new Error("No period to write in");
		return period;
	}
	/** Only of a head that opened: the nonce of another one is the server's word. */
	const nameToMark = (head: Held | undefined): string =>
		!head || head.bad ? "" : head.seal.name;
	/** The head of an upload, on the head the server has now. */
	function headPayload(
		batch: string,
		writes: readonly Sealed[],
		own: { writer: string; count: number },
		told: KnownUploads,
	): Payload {
		const head = core.head();
		const { sums, isAnew } = checksum.after(
			core.headAsCounted(),
			held.records,
			writes,
		);
		const mended = head?.fix && mendedPayload(head, undefined).mended;
		const mark: Payload = mended ? { mended } : {};
		const phones = head?.p?.phones as Payload | undefined;
		return {
			...head?.p,
			...mark,
			period: periodNow(),
			phones: { ...phones, [log.phone()]: batch },
			// A copy of a damaged one may be from before a restore: what it counts is
			// this phone's own knowledge, and passed on like that.
			counts: countsAfter(head?.bad ? null : head?.p, told, {
				...own,
				at: (head?.s ?? 0) + 1,
			}),
			...sums,
			...markOf(head?.p, isAnew ? nameToMark(head) : undefined),
		};
	}

	const settledAs = (
		entry: Entry,
		{ outcome, clashes }: Ran,
		undone: boolean,
	): Settled => {
		const { action } = entry;
		const { key } = action;
		if (outcome.ok)
			return clashes.length > 0
				? {
						key,
						outcome,
						issue: { id: key, kind: "overwritten", action, clashes },
					}
				: { key, outcome };
		const { error } = outcome;
		if (action.job) host.warn("A job had nothing to do", error.code);
		// What was set aside is still listed when it cannot be kept.
		if (isKeep(action.route)) host.warn("A choice was not kept", error.code);
		return action.job || undone || isKeep(action.route)
			? { key }
			: { key, issue: { id: key, kind: "refused", action, error, entry } };
	};

	/** Whether a later pending action took this one back. */
	const isUndone = (key: string): boolean =>
		log.pending().some((u) => u.undoes?.key === key && !isUndone(u.action.key));
	const wasUndone = ({ action, undoes }: Entry, pass: Pass) =>
		isUndone(action.key) ||
		(undoes !== undefined && runner.targetOf(undoes, pass)?.ok === false);

	/** What a head takes up at most: it may get a mark it does not have yet. */
	const roomForHead = (told: KnownUploads) =>
		sealedSize({
			...headPayload(core.newName(), [], SOME, told),
			unproven: "x".repeat(32),
		});

	/** The records of these changes, by their ids. */
	const touchedBy = (changes: Ran["changes"]): string[] =>
		changes.flatMap(({ table, before, after }) =>
			isRecordModel(table)
				? [core.idOf(table, rowIdOf(table, (after ?? before) as WireRow))]
				: [],
		);
	/**
	 * Whether an action that ran and sends nothing is done. By the rows it ran on it
	 * is: another phone did the same, or the server has it already. While this phone
	 * holds rows that no head accounts for, those may be of another vault, and an
	 * action that is settled never runs again. So it is idle (action-log.ts): it runs
	 * with each upload until the vault is proven, and holds up nothing. One that this
	 * phone took back itself never was.
	 */
	const isDone = (
		proof: Proven | null,
		{ entry, ran, undone }: { entry: Entry; ran: Ran; undone: boolean },
		{ writes }: Plan,
	): boolean =>
		proof !== null ||
		!held.feed().unsure ||
		!ran.outcome.ok ||
		undone ||
		// The undo of one that was never sent goes with it.
		(!!entry.undoes && !log.entries.get(entry.undoes.key)?.sentAt) ||
		!!entry.action.job ||
		touchedBy(ran.changes).some((id) => writes.has(id));

	/** Runs the pending actions until an upload is full. */
	async function gather(
		proof: Proven | null,
		told: KnownUploads,
	): Promise<Gathered> {
		rows.confirmed();
		const room = roomForHead(told);
		const pass = newPass();
		const runs: { entry: Entry; ran: Ran; undone: boolean }[] = [];
		let plan = proof ? await core.mendLegs(proof, pass) : EMPTY_PLAN;
		for (const entry of log.pending()) {
			const tx = rows.begin();
			const ran = await runner.run(entry, pass);
			if (ran.outcome.ok) {
				const next = core.added(plan, ran.changes, ran.times, entry);
				if ("code" in next) ran.outcome = { ok: false, error: next };
				else if (fits(next, room)) plan = next;
				else if (plan.writes.size > 0) {
					// The next upload starts here.
					rows.rollback(tx);
					break;
				} else ran.outcome = { ok: false, error: TOO_LARGE };
			}
			core.keep(pass, entry.action.key, ran, tx);
			runs.push({ entry, ran, undone: wasUndone(entry, pass) });
		}
		// The screens run them all again, on what is confirmed by then.
		rows.confirmed();
		const settles: Settled[] = [];
		for (const one of runs) {
			const { entry, ran, undone } = one;
			const isOver = isDone(proof, one, plan);
			await log.setIdle(entry.action.key, !isOver);
			if (isOver) settles.push(settledAs(entry, ran, undone));
		}
		return { plan, settles };
	}

	/** Settles actions that come to nothing for the server: undone, refused or already done. */
	async function settleHere(settles: Settled[], undo: Batch["undo"]) {
		if (settles.length === 0) return;
		const batch: Batch = {
			id: core.newName(),
			base: 0,
			local: true,
			wrote: {},
			settles,
			undo,
		};
		// In the journal first: run again halfway, an undo would miss its action.
		await log.sending(batch);
		await core.settle(batch);
	}

	/**
	 * What the person decided on with these actions, by record: a kept choice, and
	 * the undo of one that was sent. One that is kept and taken back again before it
	 * leaves was never said.
	 */
	function decidedWith(settles: readonly Settled[]): Map<string, Decided> {
		const said = new Map<string, Decided>();
		const add = ({ input }: Entry["action"], what: keyof Decided) => {
			for (const { table, rowId, seen = [] } of (input as KeepInput).rows) {
				const id = core.idOf(table, rowId);
				const now = said.get(id);
				said.set(id, { ...now, [what]: [...(now?.[what] ?? []), ...seen] });
			}
		};
		for (const { key, outcome } of settles) {
			const entry = log.entries.get(key);
			if (!outcome?.ok || !entry) continue;
			const { action, undoes } = entry;
			if (isKeep(action.route) && !isUndone(key)) add(action, "told");
			const kept = undoes && log.entries.get(undoes.key);
			if (isUndoKeep(action.route) && kept?.sentAt && isKeep(kept.action.route))
				add(kept.action, "untold");
		}
		return said;
	}

	/** The records to be written again now, as many as fit; the head goes with every upload. */
	function mends(
		isDueNow: (record: Held) => boolean,
		told: KnownUploads,
	): Plan["writes"] {
		const at = idOfHead();
		let writes: Plan["writes"] = new Map();
		const room = roomForHead(told);
		const names = core.vouchedNames();
		for (const [id, record] of held.records) {
			if (id === at || !isDueNow(record)) continue;
			const next = new Map(writes).set(
				id,
				planned(mendedPayload(record, names?.get(id))),
			);
			if (writes.size > 0 && !fits({ ...EMPTY_PLAN, writes: next }, room))
				break;
			writes = next;
		}
		return writes;
	}

	/**
	 * The next upload, in the journal before it leaves, or null when there is
	 * nothing to send. `isWanted`: a head is wanted even when nothing goes with it.
	 */
	async function prepare(isWanted: boolean): Promise<Upload | null> {
		await core.catchUp();
		const last = core.head();
		const proof = core.proof(last);
		const state = core.vaultState(last, proof);
		const told = passedOn(vouchedIn(proof));
		const isDueNow = (record: Held) => isDue(record, state);
		// Only what may go now: the rest waits, and holds up nothing (due.ts).
		const isMending = [...held.records.values()].some(isDueNow);
		// All a restore lost is decided by now, and only this phone knows: one head
		// tells the others.
		const now = last?.p;
		const isTelling = !!now && isNews(told, now);
		const raise = isWanted || isTelling;
		const isAmiss = proof !== null && legsAmiss(held.records).length > 0;
		const isIdle = log.pending().length === 0 && !isAmiss;
		if (isIdle && !raise && !isMending) return null;
		if (!writable(last)) return null;
		// Alone, so what the actions do then goes on top of what every phone has.
		const { plan, settles } = isMending
			? { plan: { ...EMPTY_PLAN, writes: mends(isDueNow, told) }, settles: [] }
			: await gather(proof, told);
		const undo = [...plan.undo];
		// All that is left waits for a vault that is proven.
		const isNothing = plan.writes.size === 0 && settles.length === 0;
		if (isNothing && !isMending && !raise) return null;
		// While an earlier upload may be stored, "nothing to send" and "refused"
		// are only true of the rows without it. The head goes alone then: the
		// server takes it only when that upload never came.
		if (
			!isMending &&
			plan.writes.size === 0 &&
			log.batches.size === 0 &&
			!raise
		) {
			await settleHere(settles, undo);
			return null;
		}
		const id = core.newName();
		const at = idOfHead();
		const baseOf = (record: string) => held.records.get(record)?.s ?? 0;
		const as = await nextCount();
		const era = labelOf(p, periodNow());
		const wrote: Batch["wrote"] = {};
		const sealed: Upload["writes"] = [];
		const add = (
			write: Upload["writes"][number],
			payload: Payload,
			seen: readonly string[],
		): Sealed => {
			const { id: record, baseVersion } = write;
			const name = sealOf(write);
			const version = baseVersion + 1;
			sealed.push(write);
			wrote[record] = { version, payload, seal: { name, seen } };
			return { id: record, seal: name };
		};
		const decided = decidedWith(settles);
		const names = [...plan.writes].map(([record, { payload }]) => {
			const now = held.records.get(record);
			const seen = seenAfter(p, now, decided.get(record));
			const words = { era, seen };
			const base = baseOf(record);
			const write = sealWrite(p, keys(), record, base, payload, words);
			return add(write, payload, seen);
		});
		// The head last: it counts what the others are sealed under.
		const head = headPayload(id, names, as, told);
		add(sealHead(p, keys(), baseOf(at), head), head, []);
		await log.sending({ id, base: baseOf(at), as, wrote, settles, undo });
		return { id, writes: sealed };
	}

	return { prepare };
}
