/**
 * Budget movements are append-only: a movement is booked and never edited, so
 * two devices never conflict on one. The device never books the server's
 * undo rows (kind UNDO, a random id, `revertsId`): taking back a movement it
 * has not sent is a discard (the undo token deletes the row), and taking back
 * a sent one is the server's. There is no device mirror.
 */
import { tableReads, tableWrites } from "./crud";
import type { Reader, TableRows, Writer } from "./port";

export type MovementRow = TableRows["budgetMovements"];

export function movementReads(r: Reader) {
	const movements = tableReads(r, "budgetMovements");
	return {
		...movements,
		inMonth: (month: number): MovementRow[] =>
			movements.list().filter((m) => m.month === month),
	};
}

export function movementRepo(w: Writer) {
	const reads = movementReads(w);
	const movements = tableWrites(w, "budgetMovements");
	return {
		...reads,
		/** Appends a movement; an existing id throws InvalidInputError. */
		book: (row: MovementRow) => movements.insert(row),
	};
}
