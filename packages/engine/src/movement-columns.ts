/**
 * The columns of a movement row a device keeps, with how each is compared:
 * the one owner of the list, read by the write compare (write-parity-movement)
 * and by the conformance of the device against the server
 * (movement-conformance.ts). A column added to the row type fails to compile
 * until it is named here.
 */
import { dec } from "@retrospend/domain/precise-decimal";
import type { TableRows } from "./port";
import { byKey, type Columns, exact } from "./wealth-columns";

export const MOVEMENT_COLUMNS: Columns<TableRows["budgetMovements"]> = {
	id: byKey,
	bookId: exact,
	month: exact,
	fromEnvelopeId: exact,
	toEnvelopeId: exact,
	// The amount is the book currency as decimal text, equal by value ("1545" and "1545.00").
	amount: (a, b) => dec(String(a)).eq(dec(String(b))),
	kind: exact,
	batchId: exact,
	revertsId: exact,
	sourceExpenseId: exact,
};
