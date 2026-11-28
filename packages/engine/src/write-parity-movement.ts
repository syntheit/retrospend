/**
 * Write parity for a budget movement: the row of an acked entry held to the
 * row a pull brought. Movements are append-only and carry no version, so
 * there is nothing for the ack to name; a row the pull does not have is a
 * skip (never a difference), as for the other families.
 *
 * A SET is the one row whose amount and direction are the server's call: the
 * device computed its delta for the preview from the book as it stood, and
 * the server computes it again at send (movement.service.ts assignRows). A
 * zero delta also writes no row there. So for a SET the compare holds the
 * month, the kind, the batch, the book and which envelope it names, and
 * leaves the delta (amount, and which end is the envelope) alone.
 */
import { dec } from "@retrospend/domain/precise-decimal";
import type { MovementChange } from "./device/pending";
import type { Reader, TableRows } from "./port";
import type { AckedWrite, SkipCode, WriteVerdict } from "./write-parity";

type Row = TableRows["budgetMovements"];

/** Every column of a movement row a write decides. */
const COLUMNS = [
	"bookId",
	"month",
	"fromEnvelopeId",
	"toEnvelopeId",
	"kind",
	"batchId",
	"revertsId",
	"sourceExpenseId",
	"amount",
] as const satisfies readonly (keyof Row)[];

/** The columns of a SET that are the server's call at send: its delta. */
const SET_DELTA = new Set<string>(["fromEnvelopeId", "toEnvelopeId", "amount"]);

/** The envelope a row moves money to or from; the other end of a SET is always To assign. */
const envelopeOf = (row: Row) => row.toEnvelopeId ?? row.fromEnvelopeId;

/** The names of the columns that differ: the amount by value, a SET's delta left out. */
export function differingMovementColumns(device: Row, server: Row): string[] {
	const set = device.kind === "SET";
	const differs: string[] = COLUMNS.filter((k) => {
		if (set && SET_DELTA.has(k)) return false;
		return k === "amount"
			? !dec(device.amount).eq(dec(server.amount))
			: device[k] !== server[k];
	});
	if (set && envelopeOf(device) !== envelopeOf(server))
		differs.push("envelopeId");
	return differs;
}

const skipped = (id: string, code: SkipCode): WriteVerdict => ({
	id,
	outcome: "skipped",
	code,
});

export function compareMovement(
	live: Reader,
	change: MovementChange,
	_acked: AckedWrite,
): WriteVerdict {
	const { id, after } = change;
	const pulled = live.get("budgetMovements", id);
	if (!pulled) return skipped(id, "gone_already");
	const fields = differingMovementColumns(after, pulled);
	return fields.length === 0
		? { id, outcome: "match" }
		: { id, outcome: "differs", fields };
}
