// Runs one stored action on whatever the rows are now: an edit is fitted to
// them, an undo gets the token of its action's newest run.
import {
	isRecordModel,
	type RecordModel,
	recordSpec,
} from "@retrospend/api-contract/protection-inventory";
import type { WireRow } from "@retrospend/api-contract/protection-rows";
import { canonicalJson, rowPrint } from "@retrospend/crypto";
import type { ActionLog, Entry } from "./action-log";
import { LEG_MOVES } from "./derived";
import {
	editOf,
	fieldsNow,
	leftAloneBy,
	ROW,
	rebase,
	type Times,
	timesAfter,
} from "./edits";
import { legsBefore } from "./entry-legs";
import {
	isAsWanted,
	isKeep,
	isUndoKeep,
	keepInputOf,
	keepRows,
	turnedAround,
} from "./keep";
import { areThere, isAnyThere, removeRow } from "./keep-tables";
import { runOnWhatIsLeft } from "./left";
import { MADE_AGAIN, nameOf as nameOfRow } from "./namers";
import { chosenIn, rowsOfToken, standingKeeps } from "./other-keeps";
import { type Payload, rowIdOf } from "./records";
import type { Rows } from "./rows";
import type { Action, Clash, FullRow, Host, Outcome, RowChange } from "./types";
import { makesMonthFigures, standInsFor, unreadCategoryOf } from "./unread";

export const refuse = (code: string, status: number): Outcome => ({
	ok: false,
	error: { code, status },
});

/** Rows many actions move at once. A handler's own checks guard them in an undo. */
const MOVED_TOGETHER = new Set([
	...Object.keys(LEG_MOVES),
	"BudgetBook",
	"MonthClose",
]);

type Named = [table: RecordModel, id: string | null | undefined][];
const listed = (input: unknown): Named =>
	(input as { ids: string[] }).ids.map((id) => ["Expense", id]);
/**
 * Writes whose answer over a row that is not there passes for done, by the rows
 * they name: the bulk ones leave it out and answer ok, and a link to a category
 * or an envelope that is gone is dropped (device-server, link-notes.ts). Any
 * other write is refused, and listed.
 */
export const PASSES_OVER: Readonly<Record<string, (input: unknown) => Named>> =
	{
		"expenses.bulkCategory": listed,
		"expenses.bulkDelete": listed,
		"phone.setLinks": (input) => {
			const { expense, forgive } = input as Record<
				string,
				Record<string, string | null> | undefined
			>;
			return [
				["Category", expense?.categoryId],
				["Envelope", forgive?.envelopeId],
			];
		},
	};

/** A handler broke off instead of answering. The step it was in starts over on a new database, or is refused. */
export class BrokenRun extends Error {
	override readonly name = "BrokenRun";
	/** `action`: the stored action it was running, if any. */
	constructor(readonly action?: string) {
		super("A handler broke off");
	}
}

export interface Ran {
	outcome: Outcome;
	changes: RowChange[];
	clashes: Clash[];
	/** The new times of each record it changed. */
	times: Map<string, Times>;
	/** Of the undo of a Keep: the rows it took out that nobody had chosen, by name (undo-keep.ts). */
	took: readonly string[];
}
/** What the actions run so far on these rows came to, and when each record they changed last changed. */
export interface Pass {
	outcomes: Map<string, Outcome>;
	times: Map<string, Times>;
}
export const newPass = (): Pass => ({ outcomes: new Map(), times: new Map() });

export function createRunner(
	host: Host,
	rows: Rows,
	log: ActionLog,
	userId: () => string,
	records: {
		idOf(table: string, rowId: string): string;
		timesOf(recordId: string): Times | undefined;
		isUnknown(recordId: string): boolean;
		isOpenLoss(recordId: string): boolean;
		/** The person is asked about the balance of this account (mend.ts). */
		isAsked(recordId: string): boolean;
		/** Whether whoever wrote what is there had seen the first of these versions (sealing.ts). */
		hadSeen(recordId: string, versions: readonly string[]): boolean;
		/** Of the whole account: records nobody here can read, or none but ones that were given up. */
		loss(): "none" | "unread" | "gone";
	},
) {
	const p = host.crypto;
	/** Actions whose handler broke off: refused from then on, so one of them cannot stop the rest. */
	const broken = new Set<string>();
	const idOf = ({ table, before, after }: RowChange) =>
		records.idOf(
			table,
			rowIdOf(table as RecordModel, (after ?? before) as WireRow),
		);

	async function handle(
		call: {
			route: readonly string[];
			input: unknown;
			at: string;
			seed: string;
		},
		timeZone: string,
		key?: string,
	): Promise<Outcome> {
		const full = { ...call, userId: userId(), timeZone };
		try {
			return await host.handlers.run(rows.db(), full);
		} catch (error) {
			host.warn(
				"A handler failed",
				`${call.route.join(".")} ${(error as Error | null)?.name}`,
			);
			rows.giveUp();
			if (key) broken.add(key);
			throw new BrokenRun(key);
		}
	}

	const recordOf = (table: string, key: FullRow["row"]) =>
		records.idOf(table, rowIdOf(table as RecordModel, key as WireRow));
	const isUnknown = (table: string, key: FullRow["row"]) =>
		records.isUnknown(recordOf(table, key));

	/** Nobody here can read this row. One that was given up is gone, whoever may still put it back. */
	const isLost = async (table: string, id: string) =>
		records.isOpenLoss(recordOf(table, { id })) &&
		!(await areThere(rows.db(), [{ table, key: { id } }]));

	/** Rows for the time of one run, in place of ones nobody here can read. */
	const standIn = (input: unknown, undoes: Entry["undoes"]) => {
		const undone = undoes && log.entries.get(undoes.key)?.names;
		return standInsFor(rows.db(), input, undone, userId(), isLost);
	};

	const nameOf = (c: RowChange) => nameOfRow(c.table, c.id);
	const printOf = (row: FullRow["row"] | null) =>
		row ? rowPrint(p, [], row as Payload) : "";
	const sealed = (changes: readonly RowChange[]) =>
		changes.filter((c) => isRecordModel(c.table));
	/** A print of each row an undo changes, as it was before. */
	const undone = (changes: readonly RowChange[], took: readonly string[]) =>
		Object.fromEntries(
			sealed(changes)
				.filter(
					(c) => !MOVED_TOGETHER.has(c.table) && !took.includes(nameOf(c)),
				)
				.map((c): [string, string] => [nameOf(c), printOf(c.before)]),
		);
	/** What to remember of the rows as they were: an undo of all it changes, any action of what it deletes. */
	function prints(
		undoes: Entry["undoes"],
		{ changes, took }: Pick<Ran, "changes" | "took">,
	): Entry["saw"] {
		if (undoes) return undone(changes, took);
		const gone = sealed(changes).filter((c) => !c.after);
		return gone.length > 0
			? Object.fromEntries(gone.map((c) => [nameOf(c), printOf(c.before)]))
			: undefined;
	}

	/** The rows an action put in, by key. */
	function madeBy(changes: readonly RowChange[]): Entry["made"] {
		const made = sealed(changes).flatMap(({ table, before, after }) => {
			if (before || !after) return [];
			const { key } = recordSpec(table as RecordModel);
			return [
				{ table, key: Object.fromEntries(key.map((c) => [c, after[c]])) },
			];
		});
		return made.length > 0 ? made : undefined;
	}

	const timesOf = (id: string, pass: Pass) =>
		pass.times.get(id) ?? records.timesOf(id);

	/** What an action came to last: it may have run again since the person was told. */
	const cameTo = ({ action, sentOutcome, outcome }: Entry, pass: Pass) =>
		pass.outcomes.get(action.key) ?? sentOutcome ?? outcome;
	const targetOf = (undoes: NonNullable<Entry["undoes"]>, pass: Pass) => {
		const entry = log.entries.get(undoes.key);
		return entry ? cameTo(entry, pass) : pass.outcomes.get(undoes.key);
	};
	function withNewestToken(
		input: unknown,
		undoes: Entry["undoes"],
		pass: Pass,
	): unknown {
		const target = undoes && targetOf(undoes, pass);
		const value = target?.ok ? (target.value as Payload) : undefined;
		const token = undoes && value?.[undoes.token];
		return token ? { ...(input as object), token } : input;
	}

	/** Runs a write on the rows as the account's losses leave them. */
	async function onRows(
		input: unknown,
		run: () => Promise<Outcome>,
	): Promise<Outcome> {
		const loss = records.loss();
		if (loss === "gone") return runOnWhatIsLeft(rows, input, run);
		const outcome = await run();
		// A handler counts on the rows an entry names, and stops without them.
		return loss === "unread" && !outcome.ok && outcome.error.status >= 500
			? refuse("record_unreadable", 409)
			: outcome;
	}

	/**
	 * The same of a write that makes an entry again whose leg is still there without
	 * it: the undo of a deletion. It brings a leg of its own, and beside the old one
	 * the entry would move its money twice. So the old one goes, and the write runs
	 * on the rows without it: to take it out afterwards would hold what the budget
	 * counts to a balance that nobody had.
	 */
	async function onEntries(
		input: unknown,
		run: () => Promise<Outcome>,
	): Promise<Outcome> {
		const db = rows.db();
		const start = rows.begin();
		const outcome = await onRows(input, run);
		const old = outcome.ok ? await legsBefore(db, db.changesSince(start)) : [];
		if (old.length === 0) {
			rows.commit(start);
			return outcome;
		}
		rows.rollback(start);
		for (const leg of old) await removeRow(db, leg);
		return onRows(input, run);
	}

	/** The input of an edit over what the rows are now, for one made on older rows. */
	async function fitted(
		{ action, zone, base }: Pick<Entry, "action" | "zone" | "base">,
		pass: Pass,
	): Promise<{ input: unknown; clashes: Clash[] }> {
		const { input } = action;
		const edit = editOf(action.route);
		const now = edit && base && (await fieldsNow(edit, rows.db(), input, zone));
		if (!now) return { input, clashes: [] };
		const id = records.idOf(edit.table, String((input as Payload)[edit.id]));
		return rebase(edit, input, base, now, timesOf(id, pass) ?? {}, action.at);
	}

	/** The new times of what an action changed, and what of it is not as the person saw it. */
	function compared(
		{
			action,
			undoes,
			saw,
			base,
		}: Pick<Entry, "action" | "undoes" | "saw" | "base">,
		changes: readonly RowChange[],
		pass: Pass,
		/** Rows it took out that nobody chose: it goes by the rows as they are now. */
		took: readonly string[],
	): Pick<Ran, "times" | "clashes"> & { changedSince: boolean } {
		const times = new Map<string, Times>();
		const clashes: Clash[] = [];
		const leftAlone = leftAloneBy(action.route, action.input, base);
		let changedSince =
			undoes !== undefined &&
			saw !== undefined &&
			!pass.outcomes.has(undoes.key) &&
			canonicalJson(saw) !== canonicalJson(undone(changes, took));
		for (const change of sealed(changes)) {
			const id = idOf(change);
			const known = timesOf(id, pass);
			times.set(id, timesAfter(change, known, action.at, leftAlone));
			if (
				change.after ||
				!saw ||
				took.includes(nameOf(change)) ||
				saw[nameOf(change)] === printOf(change.before)
			)
				continue;
			// A delete, of a row that is not as the person saw it.
			if ((known?.[ROW] ?? "") > action.at) changedSince = true;
			else if (
				!undoes &&
				saw[nameOf(change)] &&
				!MOVED_TOGETHER.has(change.table)
			)
				clashes.push({
					kept: "mine",
					mine: { deleted: true },
					theirs: change.before ?? {},
				});
		}
		return { times, clashes, changedSince };
	}

	/**
	 * Whether what a kept action was to do is so already. Its rows are there: its
	 * upload was taken for lost, and another phone put them back. The rows of a
	 * Keep anybody may put back, so all it is about is asked. Or what it was
	 * to take back is gone: a restore or another phone took it. Not while it is
	 * only that nobody here can read it.
	 */
	const isDone = async ({ made, action }: Pick<Entry, "made" | "action">) => {
		if (!made || !(await areThere(rows.db(), made))) return false;
		const { route, input } = action;
		const isOwn = isKeep(route) || isUndoKeep(route);
		return (
			!isOwn ||
			isAsWanted(
				rows.db(),
				keepInputOf(route, input),
				({ table, rowId, seen }) =>
					records.hadSeen(records.idOf(table, rowId), seen ?? []),
			)
		);
	};
	const isTakenBack = async ({ undoes }: Pick<Entry, "undoes">) => {
		const made = undoes && log.entries.get(undoes.key)?.made;
		if (!made || (await isAnyThere(rows.db(), made))) return false;
		return !made.some(({ table, key }) => isUnknown(table, key));
	};
	/** A write that would pass over a row nobody here can read, and answer that it is done. */
	const passesOver = async ({ route, input }: Action): Promise<boolean> => {
		for (const [table, id] of PASSES_OVER[route.join(".")]?.(input) ?? [])
			if (
				id &&
				isUnknown(table, { id }) &&
				!(await areThere(rows.db(), [{ table, key: { id } }]))
			)
				return true;
		return false;
	};

	/** Runs an action on the rows as they are; `pass` holds what the actions before it came to in this run. */
	async function run(
		entry: Omit<Entry, "n" | "outcome"> & Pick<Partial<Entry>, "outcome">,
		pass: Pass,
	): Promise<Ran> {
		const { action, zone, undoes, outcome: told } = entry;
		const stopped = (outcome: Outcome): Ran => ({
			outcome,
			changes: [],
			clashes: [],
			times: new Map(),
			took: [],
		});
		if (broken.has(action.key)) return stopped(refuse("internal", 500));
		const target = undoes && targetOf(undoes, pass);
		if (target && !target.ok) return stopped(target);
		// Once: a second one would list the choice again with nothing to take out.
		if (
			isUndoKeep(action.route) &&
			(!undoes || isTakenOut(undoes.key, action.key))
		)
			return stopped(refuse("undo_not_valid", 409));
		if (await isDone(entry)) return stopped(told ?? { ok: true, value: null });
		if (await passesOver(action))
			return stopped(refuse("record_unreadable", 409));
		const fit = await fitted(entry, pass);
		const input = withNewestToken(fit.input, undoes, pass);
		const db = rows.db();
		const tx = rows.begin();
		const isOwn = isKeep(action.route) || isUndoKeep(action.route);
		const standIns = isOwn ? [] : await standIn(input, undoes);
		db.load(standIns);
		const kept = keepInputOf(action.route, input);
		const keeps = isOwn
			? standingKeeps(log, entry, (e) => cameTo(e, pass))
			: [];
		const {
			outcome: done,
			clashes,
			counts,
			took = [],
		} = isOwn
			? await keepRows(db, kept, action.at, {
					isUnknown,
					move: async (row) => {
						const { checkMove } = host.handlers;
						const { at } = action;
						const call = { row, at, userId: userId(), timeZone: zone };
						return checkMove?.(db, call) ?? refuse("cannot_keep", 409);
					},
					undoing: {
						isChosen: (name) => keeps.some(({ chosen }) => chosen.has(name)),
						isIncomplete: records.loss() !== "none",
						took: entry.took,
					},
				})
			: {
					outcome: await onEntries(input, () =>
						handle({ ...action, input }, zone, action.key),
					),
					clashes: fit.clashes,
					counts: undefined,
					took: undefined,
				};
		db.unload(standIns);
		const changes = done.ok ? db.changesSince(tx) : [];
		// The last word on that month on every phone, made without a record that
		// may still be read. Whatever the action was, all of it is refused: what
		// follows a close goes by it.
		if (!isOwn && records.loss() === "unread" && makesMonthFigures(changes)) {
			tx.commit();
			return stopped(refuse("record_unreadable", 409));
		}
		let outcome: Outcome = done;
		if (done.ok && isKeep(action.route)) {
			const undo = turnedAround(changes, idOf, counts ?? [], chosenIn(kept));
			undo.rows = await rowsOfToken(db, kept, undo.rows, keeps, {
				idOf: records.idOf,
				timesOf: (id) => timesOf(id, pass),
			});
			const asks = undo.parents.flatMap(({ table, id }) =>
				records.isAsked(records.idOf(table, id)) ? [id] : [],
			);
			if (asks.length > 0) undo.asks = asks;
			// Named, as two that found nothing to do would have the same one.
			const token = JSON.stringify({ kept: action.key, ...undo });
			outcome = { ok: true, value: { undo: token } };
		}
		// What a refused one did by then is out before anybody looks at the rows.
		if (!outcome.ok) tx.rollback();
		if (!outcome.ok && told && (await isTakenBack(entry))) return stopped(told);
		const {
			times,
			clashes: more,
			changedSince,
		} = compared(entry, changes, pass, took);
		// The undo of a Keep that finds nothing of the choice there is done as well:
		// a restore took what was kept. What that had brought along stays then.
		const isNothing =
			outcome.ok &&
			sealed(changes).every(
				(c) => took.includes(nameOf(c)) || MADE_AGAIN.includes(c.table),
			);
		if (isNothing && changedSince && told && isUndoKeep(action.route)) {
			tx.rollback();
			return stopped(told);
		}
		if (outcome.ok) tx.commit();
		return {
			outcome:
				outcome.ok && changedSince ? refuse("changed_since", 409) : outcome,
			changes,
			clashes: [...clashes, ...more],
			times,
			took,
		};
	}

	/** Runs a step again, on a new database, when a stored action broke off: it is refused the next time. */
	async function startingOver<T>(work: () => Promise<T>): Promise<T> {
		for (;;)
			try {
				return await work();
			} catch (error) {
				const again =
					error instanceof BrokenRun &&
					log.pending().some((entry) => entry.action.key === error.action);
				if (!again) throw error;
			}
	}

	/** Whether an undo before this one, if it is in the journal, took a kept choice out again. */
	const isTakenOut = (kept: string, by?: string): boolean => {
		const { n = Number.POSITIVE_INFINITY } = log.entries.get(by ?? "") ?? {};
		return [...log.entries.values()].some(
			(e) => e.undoes?.key === kept && isUndoKeep(e.action.route) && e.n < n,
		);
	};

	/** The action whose token an input carries. The same choice kept twice has one token: the one still in counts. */
	function undoneBy(input: unknown): Entry["undoes"] {
		const token = (input as { token?: unknown } | null)?.token;
		if (typeof token !== "string") return undefined;
		let found: Entry["undoes"];
		for (const { action, outcome, sentOutcome } of log.entries.values())
			for (const told of [outcome, sentOutcome])
				for (const name of ["undo", "redo"] as const)
					if (told?.ok && (told.value as Payload | null)?.[name] === token) {
						if (!isTakenOut(action.key))
							return { key: action.key, token: name };
						found ??= { key: action.key, token: name };
					}
		return found;
	}

	return {
		handle,
		/** The person asked for it again. */
		allowAgain: (key: string) => broken.delete(key),
		/** An upload is made: what broke off for a screen, on fewer rows or while the phone slept, says nothing of that. */
		allowAll: () => broken.clear(),
		startingOver,
		prints,
		madeBy,
		targetOf,
		withNewestToken,
		undoneBy,
		isLost,
		standIn,
		unreadCategoryOf: (model: "expense" | "sharedTransaction", id: string) =>
			unreadCategoryOf(rows.db(), model, id, isLost),
		run,
	};
}
