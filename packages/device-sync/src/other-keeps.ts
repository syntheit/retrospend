// What the journal says of the Keeps for the undo of one (undo-keep.ts has the
// rule): what a Keep put in, which other Keeps stand, and what is listed again.
//
// A row that a Keep needs and finds there is recorded in its token as if it had
// put it in, but only when an earlier Keep of this phone that stands did and the
// row was not deleted since. So the account that the first of two transfers
// brought goes with the last of them. Nor is a leg somebody else's that was there
// without its entry, when the Keep puts that in: nobody could read the entry for a
// while. Any other row it finds is not the Keep's, and stays.
import type { RecordModel } from "@retrospend/api-contract/protection-inventory";
import type { ActionLog, Entry } from "./action-log";
import { type Aside, wholesOf } from "./aside";
import { deletedAt, type Times } from "./edits";
import {
	isKeep,
	isUndoKeep,
	type KeepInput,
	keepInputOf,
	turnedAround,
	UNDO_KEEP_ROUTE,
} from "./keep";
import { findRow } from "./keep-tables";
import { nameOf } from "./namers";
import type { DeviceDb, FullRow, Outcome, RowChange } from "./types";

/** A Keep that ran before an action and is not taken back. */
export interface Standing {
	at: string;
	/** The rows its choice put in or changed. */
	chosen: ReadonlySet<string>;
	/** The rows it put in, or found there from an earlier one, by its newest run. */
	put: ReadonlySet<string>;
}

/** The rows the person chose, of a choice: the ones it wants there, new or changed, and not what an earlier Keep of it brought along. */
export const chosenIn = ({ rows }: Pick<KeepInput, "rows">): string[] =>
	rows.flatMap(({ table, rowId, change, brought }) =>
		change !== "removed" && !brought ? [nameOf(table, rowId)] : [],
	);

/** `cameTo`: what an action came to last. */
export function standingKeeps(
	log: Pick<ActionLog, "entries">,
	{ action, undoes }: Pick<Entry, "action" | "undoes">,
	cameTo: (entry: Entry) => Outcome,
): Standing[] {
	const { n = Number.POSITIVE_INFINITY } = log.entries.get(action.key) ?? {};
	const before = [...log.entries.values()].filter((e) => e.n < n);
	const isOver = new Set([
		undoes?.key,
		...before.flatMap((e) =>
			isUndoKeep(e.action.route) && e.undoes && cameTo(e).ok
				? [e.undoes.key]
				: [],
		),
	]);
	return before.flatMap((entry): Standing[] => {
		const { route, input, key, at } = entry.action;
		if (!isKeep(route) || isOver.has(key)) return [];
		const outcome = cameTo(entry);
		if (!outcome.ok) return [];
		const { undo: token } = (outcome.value ?? {}) as { undo?: string };
		const { rows } = keepInputOf(UNDO_KEEP_ROUTE, { token });
		const put = rows.filter(({ change }) => change === "removed");
		return [
			{
				at,
				chosen: new Set(chosenIn(input as KeepInput)),
				put: new Set(put.map(({ table, rowId }) => nameOf(table, rowId))),
			},
		];
	});
}

/**
 * The rows of a Keep's token. `own`: what its run changed. To that come the rows
 * it needs and found there from an earlier Keep, which go out with its undo as if
 * it had put them in: whole, also when it changed one of them. Its leg would go
 * alone otherwise.
 */
export async function rowsOfToken(
	db: DeviceDb,
	input: KeepInput,
	own: KeepInput["rows"],
	keeps: readonly Standing[],
	records: {
		idOf(table: string, rowId: string): string;
		timesOf(record: string): Times | undefined;
	},
): Promise<KeepInput["rows"]> {
	const chosen = new Set(chosenIn(input));
	const needed = new Map<string, FullRow>();
	for (const row of input.parents) needed.set(nameOf(row.table, row.id), row);
	for (const { table, rowId, mine, change, brought } of input.rows) {
		const name = nameOf(table, rowId);
		if (change === "added" && !brought && mine)
			needed.set(name, { table, id: rowId, row: mine });
		// Of one it only changes, the change goes back, and the row stays.
		else if (change === "edited") needed.delete(name);
	}
	const put = new Set(
		own.flatMap(({ table, rowId, change }) =>
			change === "removed" ? [nameOf(table, rowId)] : [],
		),
	);
	const found: KeepInput["rows"] = [];
	for (const [name, { table: to, id: rowId, row }] of needed) {
		const record = records.idOf(to, rowId);
		const gone = deletedAt(records.timesOf(record));
		const table = to as RecordModel;
		const isLoose =
			table === "AccountLeg" &&
			wholesOf({ table, mine: row, was: null }).some((x) => put.has(x));
		const isOurs = keeps.some(({ put, at }) => put.has(name) && gone <= at);
		if (!isOurs && !isLoose) continue;
		const was = await findRow(db, table, row);
		if (!was) continue;
		const more = chosen.has(name) ? {} : { brought: true as const };
		const base = { record, table, rowId, mine: null, was, madeAt: [] };
		found.push({ ...base, change: "removed", ...more });
	}
	const names = new Set(found.map((r) => nameOf(r.table, r.rowId)));
	return [...own.filter((r) => !names.has(nameOf(r.table, r.rowId))), ...found];
}

/**
 * The choice an undo takes back, to be listed again: under a name of its own,
 * as keeping the first one has its answer. With what the run took out that the
 * choice had only brought along, marked as that, so the next Keep brings it
 * along again and does not take it for something the person chose.
 */
export function listedAgain(
	kept: KeepInput,
	{ key: id, at }: Entry["action"],
	{ changes, took }: { changes: readonly RowChange[]; took: readonly string[] },
	records: {
		idOf(table: string, rowId: string): string;
		isAsked(record: string): boolean;
	},
): Aside {
	const idOf = ({ table, id }: RowChange) => records.idOf(table, id);
	const { rows, parents, counts, asks = [], ended } = kept;
	const gone = changes.filter((c) => took.includes(nameOf(c.table, c.id)));
	const back = turnedAround(gone, idOf, []);
	const copies = new Map(
		parents.map((row) => [nameOf(row.table, row.id), row]),
	);
	// As they are now: somebody else's Keep may have brought an older copy.
	for (const { table, rowId, mine } of back.rows)
		if (mine) copies.set(nameOf(table, rowId), { table, id: rowId, row: mine });
	for (const row of turnedAround(changes, idOf, []).parents)
		if (took.includes(nameOf(row.table, row.id)))
			copies.set(nameOf(row.table, row.id), row);
	const asked = back.rows.flatMap(({ table, rowId, record }) =>
		table === "AssetAccount" && records.isAsked(record) ? [rowId] : [],
	);
	const all = [...new Set([...asks, ...asked])];
	return {
		id,
		at,
		undone: true,
		rows: [
			...rows.filter((row) => !row.brought),
			...back.rows.map((row) => ({ ...row, brought: true as const })),
		],
		parents: [...copies.values()],
		...(counts && { counts }),
		...(all.length > 0 && { asks: all }),
		...(ended && { ended }),
	};
}
