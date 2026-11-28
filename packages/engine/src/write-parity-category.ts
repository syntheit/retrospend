/**
 * Write parity for a category write: the row of an acked entry held to the row
 * a pull brought, by the columns the conformance suite holds equal
 * (category-columns.ts, the one owner). Same rules as the account compare: a
 * row at another version than the ack named may have been written since, so it
 * is a skip, never a difference; nothing is re-booked and nothing is shown.
 *
 * Left out: the name (the device keeps none) and the version (the ack names
 * it). A category reads no rates, so only the version and the columns can make
 * it skip or differ.
 */
import {
	CATEGORY_NOT_COMPARED,
	differingCategoryColumns,
} from "./category-columns";
import type { CategoryChange } from "./category-rows";
import type { Reader } from "./port";
import type { AckedWrite, SkipCode, WriteVerdict } from "./write-parity";

const skipped = (id: string, code: SkipCode): WriteVerdict => ({
	id,
	outcome: "skipped",
	code,
});

export function compareCategory(
	live: Reader,
	change: CategoryChange,
	acked: AckedWrite,
): WriteVerdict {
	const { id, after } = change;
	const pulled = live.get("categories", id);
	// A delete stays online; a booking that deleted one expects the tombstone.
	if (after === null)
		return pulled
			? { id, outcome: "differs", fields: ["deleted"] }
			: { id, outcome: "match" };
	if (!pulled) return skipped(id, "gone_already");
	// A null version (the ack names none) never equals the pulled one.
	if (String(pulled.version) !== acked.version)
		return skipped(id, "changed_since");
	const fields = differingCategoryColumns(after, pulled, CATEGORY_NOT_COMPARED);
	return fields.length === 0
		? { id, outcome: "match" }
		: { id, outcome: "differs", fields };
}
