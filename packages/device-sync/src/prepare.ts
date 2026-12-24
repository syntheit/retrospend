// What the phone sends next: the pending actions run again over the confirmed
// rows, as many as fit in one upload, whole and in order, and a head record on
// the version the server has, so an upload made over old rows is refused as a
// whole. The head names the last upload each phone got in, and carries a
// checksum of every record.
import { sealedSize } from "@retrospend/crypto";
import type { Batch, Entry, Settled } from "./action-log";
import type { Core } from "./core";
import { writable } from "./held";
import { isKeep } from "./keep";
import { newPeriod, periodIn } from "./period";
import { EMPTY_PLAN, fits, type Plan, planned } from "./plan";
import { type Payload, sealWrite } from "./records";
import { newPass, type Pass, type Ran } from "./runner";
import type { Refusal } from "./types";

export const TOO_LARGE: Refusal = { code: "too_large", status: 413 };

export interface Upload {
	id: string;
	writes: ReturnType<typeof sealWrite>[];
}
/** What a run of the pending actions came to. */
interface Gathered {
	plan: Plan;
	settles: Settled[];
}

export function createPrepare(core: Core) {
	const { host, p, log, held, rows, runner, checksum, keys, idOfHead } = core;

	/** The head of an upload, on the head the server has now. */
	function headPayload(
		batch: string,
		writes: Iterable<{ id: string; baseVersion: number }>,
	): Payload {
		const head = core.head();
		// A head the person set aside is written over: what is held counts then.
		const last = head && !head.bad && head.aside !== head.s ? head.p : null;
		const phones = head?.p?.phones as Payload | undefined;
		return {
			...head?.p,
			period: periodIn(head?.p) ?? log.vault()?.period ?? newPeriod(p),
			phones: { ...phones, [log.phone()]: batch },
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
		const room = sealedSize(headPayload(core.newName(), []));
		const pass = newPass();
		const settles: Settled[] = [];
		let plan = EMPTY_PLAN;
		for (const entry of log.pending()) {
			const tx = rows.begin();
			const ran = await runner.run(entry, pass);
			if (ran.outcome.ok) {
				const next = core.added(plan, ran.changes, ran.times);
				if ("code" in next) ran.outcome = { ok: false, error: next };
				else if (fits(next, room)) plan = next;
				else if (plan.writes.size > 0) {
					// The next upload starts here.
					rows.rollback(tx);
					break;
				} else ran.outcome = { ok: false, error: TOO_LARGE };
			}
			core.keep(pass, entry.action.key, ran, tx);
			// Refused, and perhaps stored already: a head has to say so first.
			if (ran.outcome.ok || !log.inDoubt(entry.action.key))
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

	/**
	 * The next upload, in the journal before it leaves, or null when there is
	 * nothing to send. `raise`: a head is wanted even when nothing goes with it.
	 */
	async function prepare(raise: boolean): Promise<Upload | null> {
		await core.catchUp();
		if (log.pending().length === 0 && !raise) return null;
		if (!writable(core.head())) return null;
		const { plan, settles } = await gather();
		const undo = [...plan.undo];
		// While an earlier upload may be stored, "nothing to send" is only true of
		// the rows without it. The head goes alone then, and the server decides.
		if (plan.writes.size === 0 && log.batches.size === 0 && !raise) {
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
		const writes = new Map(plan.writes).set(
			at,
			planned(headPayload(id, versions)),
		);
		const wrote: Batch["wrote"] = {};
		const sealed = [...writes].map(([record, { payload }]) => {
			const from = baseOf(record);
			wrote[record] = { version: from + 1, print: core.print(payload) };
			return sealWrite(p, keys(), record, from, payload);
		});
		await log.sending({ id, base: baseOf(at), wrote, settles, undo });
		return { id, writes: sealed };
	}

	return { prepare };
}
