/**
 * The columns the device and the server must hold equal for a category, one
 * comparison per column. The one owner: the conformance suite (device against
 * server, row by row) and the write compare (a booked entry against the row a
 * pull brought) both read it.
 */
import type { TableRows } from "./port";
import { byKey, type Columns, exact } from "./wealth-columns";

type CategoryRow = TableRows["categories"];

/** One comparison per column of a category row: a column added to the row fails to compile until it is named here. */
export const CATEGORY_COLUMNS: Columns<CategoryRow> = {
	id: byKey,
	kind: exact,
	name: exact,
	color: exact,
	icon: exact,
	excludeByDefault: exact,
	version: exact,
};

/**
 * Left out of the write compare, and why: the name (the device keeps none
 * outside its store, category-rows.ts) and the version (the ack names it, and
 * the compare skips a row at another version instead of comparing it).
 */
export const CATEGORY_NOT_COMPARED: readonly string[] = ["name", "version"];

/** The names of the columns that differ between two category rows, leaving out `skip`. A column missing reads as null. */
export function differingCategoryColumns(
	a: object,
	b: object,
	skip: readonly string[] = [],
): string[] {
	const row = (r: object) => r as Record<string, unknown>;
	return Object.keys(CATEGORY_COLUMNS).filter(
		(k) =>
			!skip.includes(k) &&
			!(CATEGORY_COLUMNS[k as keyof CategoryRow] as (
				x: unknown,
				y: unknown,
			) => boolean)(row(a)[k] ?? null, row(b)[k] ?? null),
	);
}
