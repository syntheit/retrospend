// What the phone sends next: the pending actions run again over the confirmed
// rows, as many as fit in one upload, whole and in order, and a head record on
// the version the server has, so an upload made over old rows is refused as a
// whole. The head names the last upload each phone got in, and carries a
// checksum of every record.
import { type KnownUploads, sealedSize } from "@retrospend/crypto";
import type { Batch, Entry, Settled } from "./action-log";
import type { Core } from "./core";
import { countsAfter, isNews, newWriter, together } from "./counts";
import { isApart, writable } from "./held";
import { isKeep } from "./keep";
import { mendedPayload } from "./mend";
import { newPeriod, periodIn } from "./period";
import { EMPTY_PLAN, fits, type Plan, planned } from "./plan";
import { type Payload, sealWrite } from "./records";
import { newPass, type Pass, type Ran } from "./runner";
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

	/**
	 * What this phone may say it knew. After a restore that includes uploads the
	 * server lost: another phone would vouch for their rows, so it is said once
	 * the person has decided about each of them, and nothing is on its way back.
	 */
	function passedOn(): KnownUploads {
		const isOpen =
			log.asides().length > 0 ||
			log.pending().some(({ action }) => isKeep(action.route)) ||
			[...held.records.values()].some(isApart);
		return isOpen ? {} : (held.feed().knows ?? {});
	}
	/**
	 * The number of this phone's next upload, stored before anything can leave
	 * with it. Each is given out once: one that was tried may be stored although
	 * the phone was told that it is not, in a vault it is never shown, and a
	 * receipt that counts it would speak for the next one too.
	 */
	async function nextCount(): Promise<{ writer: string; count: number }> {
		const vault = log.vault();
		if (!vault) throw new Error("No vault to count an upload in");
		const { writer = newWriter(p), tried = 0 } = vault;
		const known = together(vault.knows, held.feed().knows);
		const count = Math.max(known[writer] ?? 0, tried) + 1;
		await log.setVault({ ...vault, writer, tried: count });
		return { writer, count };
	}

	/** The head of an upload, on the head the server has now. */
	function headPayload(
		batch: string,
		writes: Iterable<{ id: string; baseVersion: number }>,
		own: { writer: string; count: number },
	): Payload {
		const head = core.head();
		// A damaged head is written over from this phone's copy. When that is not of
		// the same version, nobody can say what it counted: what is held does then.
		const last = head && (!head.bad || head.v === head.s) ? head.p : null;
		const mended = head?.fix && mendedPayload(head).mended;
		const mark: Payload = mended ? { mended } : {};
		const phones = head?.p?.phones as Payload | undefined;
		return {
			...head?.p,
			...mark,
			period: periodIn(head?.p) ?? log.vault()?.period ?? newPeriod(p),
			phones: { ...phones, [log.phone()]: batch },
			// A copy of a damaged one may be from before a restore: what it counts is
			// this phone's own knowledge, and passed on like that.
			counts: countsAfter(head?.bad ? null : head?.p, passedOn(), {
				...own,
				at: (head?.s ?? 0) + 1,
			}),
			sum: checksum.after(last, held.records, writes),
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

	/** Runs the pending actions until an upload is full. */
	async function gather(): Promise<Gathered> {
		rows.confirmed();
		const room = sealedSize(headPayload(core.newName(), [], SOME));
		const pass = newPass();
		const settles: Settled[] = [];
		let plan = EMPTY_PLAN;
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
			settles.push(settledAs(entry, ran, wasUndone(entry, pass)));
		}
		// The screens run them all again, on what is confirmed by then.
		rows.confirmed();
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

	/** The records to be written again, as many as fit; the head goes with every upload. */
	function mends(): Plan["writes"] {
		const at = idOfHead();
		let writes: Plan["writes"] = new Map();
		const room = sealedSize(headPayload(core.newName(), [], SOME));
		for (const [id, record] of held.records) {
			if (!record.fix || id === at) continue;
			const next = new Map(writes).set(id, planned(mendedPayload(record)));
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
		const isMending = [...held.records.values()].some((r) => r.fix);
		// All a restore lost is decided by now, and only this phone knows: one head
		// tells the others.
		const now = core.head()?.p;
		const isTelling = !!now && isNews(passedOn(), now);
		const raise = isWanted || isTelling;
		if (log.pending().length === 0 && !raise && !isMending) return null;
		if (!writable(core.head())) return null;
		// A record is written again only in a vault that adds up without it, or
		// under a head that is made anew: its sum could not say which version went.
		const isNewHead = !!core.head()?.bad;
		if (isMending && !isNewHead && !core.isSound()) return null;
		// Alone, so what the actions do then goes on top of what every phone has.
		const { plan, settles } = isMending
			? { plan: { ...EMPTY_PLAN, writes: mends() }, settles: [] }
			: await gather();
		const undo = [...plan.undo];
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
		const versions = [...plan.writes.keys()].map((record) => ({
			id: record,
			baseVersion: baseOf(record),
		}));
		const as = await nextCount();
		const writes = new Map(plan.writes).set(
			at,
			planned(headPayload(id, versions, as)),
		);
		const wrote: Batch["wrote"] = {};
		const sealed = [...writes].map(([record, { payload }]) => {
			const from = baseOf(record);
			wrote[record] = { version: from + 1, payload };
			return sealWrite(p, keys(), record, from, payload);
		});
		await log.sending({ id, base: baseOf(at), as, wrote, settles, undo });
		return { id, writes: sealed };
	}

	return { prepare };
}
