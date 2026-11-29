/**
 * Write parity for an envelope edit: the row of an acked entry held to the row
 * a pull brought, by the columns the conformance suite holds equal
 * (envelope-columns.ts, the one owner). Same rules as the category compare: a
 * row at another version than the ack named may have been written since, so
 * it is a skip, never a difference; nothing is re-booked and nothing is shown.
 *
 * Left out (ENVELOPE_NOT_COMPARED): the name (the device keeps none), the
 * version (the ack names it) and the two columns the server decides at send:
 * a target's start month (its own current month) and a regroup's sort order
 * (last in the book as it is then). Everything else an edit decides, the
 * target columns, the kind, the group and the leftover rule it resets, is held.
 */
import {
	differingEnvelopeColumns,
	ENVELOPE_NOT_COMPARED,
} from "./envelope-columns";
import type { EnvelopeChange } from "./envelope-rows";
import type { Reader } from "./port";
import type { AckedWrite, SkipCode, WriteVerdict } from "./write-parity";

const skipped = (id: string, code: SkipCode): WriteVerdict => ({
	id,
	outcome: "skipped",
	code,
});

export function compareEnvelope(
	live: Reader,
	change: EnvelopeChange,
	acked: AckedWrite,
): WriteVerdict {
	const { id, after } = change;
	const pulled = live.get("envelopes", id);
	if (!pulled) return skipped(id, "gone_already");
	// A null version (the ack names none) never equals the pulled one.
	if (String(pulled.version) !== acked.version)
		return skipped(id, "changed_since");
	const fields = differingEnvelopeColumns(after, pulled, ENVELOPE_NOT_COMPARED);
	return fields.length === 0
		? { id, outcome: "match" }
		: { id, outcome: "differs", fields };
}
