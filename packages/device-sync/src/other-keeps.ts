// Rows that more than one kept choice needs. A choice brings the account of its
// transfer when that is gone, and the account may be a choice of its own; or a
// second restore lists a row again that an older choice has too. Such a row goes
// out with the undo of the last Keep that needs it, not of the first.
import type { RecordModel } from "@retrospend/api-contract/protection-inventory";
import type { WireRow } from "@retrospend/api-contract/protection-rows";
import type { ActionLog, Entry } from "./action-log";
import { findRow, isKeep, isUndoKeep, type KeepInput } from "./keep";
import { rowIdOf } from "./records";
import type { DeviceDb, SetAsideRow } from "./types";

export interface OtherKeeps {
	/** The records their choices name as lost. */
	wanted: ReadonlySet<string>;
	/** The records of what they put in, also for a row of theirs. */
	made: ReadonlySet<string>;
}

/** The Keeps that ran before this action and stand, but for the one it takes back. */
export function otherKeeps(
	log: Pick<ActionLog, "entries">,
	{ action, undoes }: Pick<Entry, "action" | "undoes">,
	idOf: (table: string, rowId: string) => string,
): OtherKeeps {
	const { n = Number.POSITIVE_INFINITY } = log.entries.get(action.key) ?? {};
	const before = [...log.entries.values()].filter((e) => e.n < n);
	const isOver = new Set([
		undoes?.key,
		...before.flatMap((e) =>
			isUndoKeep(e.action.route) && e.undoes ? [e.undoes.key] : [],
		),
	]);
	const [wanted, made] = [new Set<string>(), new Set<string>()];
	for (const { action: keep, made: rows = [] } of before) {
		if (!isKeep(keep.route) || isOver.has(keep.key)) continue;
		for (const { record, change } of (keep.input as KeepInput).rows)
			if (change === "added") wanted.add(record);
		for (const { table, key } of rows)
			made.add(idOf(table, rowIdOf(table as RecordModel, key as WireRow)));
	}
	return { wanted, made };
}

/** What the undo of a Keep takes out: not what another one still needs. */
export const withoutNeeded = (
	rows: readonly SetAsideRow[],
	{ wanted, made }: OtherKeeps,
): SetAsideRow[] =>
	rows.filter(
		({ change, record }) =>
			change !== "removed" || !(wanted.has(record) || made.has(record)),
	);

/** The rows of a choice that another Keep had put in already, as what the undo takes out once that one is undone. */
export async function putInBefore(
	db: DeviceDb,
	choice: readonly SetAsideRow[],
	{ made }: OtherKeeps,
): Promise<SetAsideRow[]> {
	const found: SetAsideRow[] = [];
	for (const row of choice) {
		const { change, record, table, mine } = row;
		if (change !== "added" || !mine) continue;
		if (!made.has(record)) continue;
		const was = await findRow(db, table, mine);
		if (was) found.push({ ...row, change: "removed", mine: null, was });
	}
	return found;
}

/** What a Keep put in beside its choice, the account of a transfer, as rows of the choice that its undo lists again. */
export const broughtAlong = (
	taken: readonly SetAsideRow[],
	choice: readonly SetAsideRow[],
): SetAsideRow[] => {
	const own = new Set(choice.map(({ record }) => record));
	return taken.flatMap((row): SetAsideRow[] =>
		row.change === "removed" && !own.has(row.record)
			? [{ ...row, change: "added", mine: row.was, was: null }]
			: [],
	);
};
