// Rows that more than one kept choice needs. A choice brings the account of its
// transfer when that is gone, and the account may be a choice of its own; or a
// second restore lists a row again that an older choice has too. Such a row goes
// out with the undo of the last Keep that needs it, not of the first.
import type { RecordModel } from "@retrospend/api-contract/protection-inventory";
import type { WireRow } from "@retrospend/api-contract/protection-rows";
import type { ActionLog, Entry } from "./action-log";
import { findRow, isKeep, isUndoKeep, type KeepInput } from "./keep";
import { rowIdOf } from "./records";
import type { DeviceDb, FullRow, SetAsideRow } from "./types";

/** Rows by table and id: there may be hundreds of Keeps, and the name of a record takes a hash. */
export interface OtherKeeps {
	/** What their choices name as lost, or need for that. */
	wanted: ReadonlySet<string>;
	/** What of that they put in themselves. */
	made: ReadonlySet<string>;
}
const nameOf = (table: string, rowId: string) => `${table}:${rowId}`;

/** The Keeps that ran before this action and stand, but for the one it takes back. */
export function otherKeeps(
	log: Pick<ActionLog, "entries">,
	{ action, undoes }: Pick<Entry, "action" | "undoes">,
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
		const { rows: lost, parents } = keep.input as KeepInput;
		for (const { table, rowId, change } of lost)
			if (change === "added") wanted.add(nameOf(table, rowId));
		for (const { table, id } of parents) wanted.add(nameOf(table, id));
		for (const { table, key } of rows)
			made.add(nameOf(table, rowIdOf(table as RecordModel, key as WireRow)));
	}
	return { wanted, made };
}

/** What the undo of a Keep takes out: not what another one still needs. */
export const withoutNeeded = (
	rows: readonly SetAsideRow[],
	{ wanted }: OtherKeeps,
): SetAsideRow[] =>
	rows.filter(
		({ change, table, rowId }) =>
			change !== "removed" || !wanted.has(nameOf(table, rowId)),
	);

/** What a choice needs and another Keep had put in already, as what the undo takes out once that one is undone. */
export async function putInBefore(
	db: DeviceDb,
	{ rows, parents }: KeepInput,
	{ made }: OtherKeeps,
	idOf: (table: string, rowId: string) => string,
): Promise<SetAsideRow[]> {
	const found = new Map<string, SetAsideRow>();
	const look = async (table: string, rowId: string, key: FullRow["row"]) => {
		const name = nameOf(table, rowId);
		if (!made.has(name)) return;
		const was = await findRow(db, table as RecordModel, key);
		if (!was) return;
		const base = { record: idOf(table, rowId), table: table as RecordModel };
		const more = { rowId, mine: null, was, madeAt: [] };
		found.set(name, { ...base, ...more, change: "removed" });
	};
	for (const { table, id, row } of parents) await look(table, id, row);
	for (const { change, table, rowId, mine } of rows)
		if (change === "added" && mine) await look(table, rowId, mine);
	return [...found.values()];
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
