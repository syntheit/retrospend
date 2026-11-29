import {
	assignRows,
	moveRow,
	type NewMovement,
} from "@retrospend/domain/envelope/movement";
import { toMinor } from "@retrospend/domain/envelope/units";
import type { DeviceMovementState } from "../movement-snapshot";
import type { TableRows } from "../port";

// The one place a booked movement row is put through the domain's rules
// again: for a queued SET the overlay replays (it lands on the amount it was
// asked to reach, over the book as it stands now) and for the discard check
// (every later queued row, caps included). Both call assignRows and moveRow
// (@retrospend/domain/envelope/movement); no rule is written here.

type Row = TableRows["budgetMovements"];

const KINDS_FROM_MOVE = new Set(["MOVE", "COVER", "UNASSIGN"]);

/**
 * What the domain writes for the row `row` that the device booked, over
 * `state`: the rows (a SET that has nothing left to do writes none). A SET
 * with its `target` is run as a SET to that Assigned again, so the delta is
 * recomputed against the current Assigned, as the server computes it at send;
 * an assign add is run as an add (its cap is the take back cap); a move,
 * cover or take back is run as the move it was. Any other kind is not one the
 * device books and stays as booked. Throws the domain's EnvelopeError for
 * what the server would refuse.
 */
export function rebookedRows(
	row: Row,
	target: number | undefined,
	state: DeviceMovementState,
): NewMovement[] {
	const { currency } = state.snapshot;
	const minor = toMinor(String(row.amount), currency);
	const envelopeId = (row.toEnvelopeId ?? row.fromEnvelopeId) as string;
	const batchId = row.batchId ?? "";
	if (row.kind === "SET" && target !== undefined)
		return assignRows(
			{
				batchId,
				month: row.month,
				mode: "set",
				items: [{ id: row.id, envelopeId, amountMinor: target }],
			},
			state.snapshot,
		);
	if (
		row.batchId !== null &&
		(row.kind === "ASSIGN" || row.kind === "UNASSIGN")
	)
		return assignRows(
			{
				batchId,
				month: row.month,
				mode: "add",
				items: [
					{
						id: row.id,
						envelopeId,
						amountMinor: row.toEnvelopeId !== null ? minor : -minor,
					},
				],
			},
			state.snapshot,
		);
	if (KINDS_FROM_MOVE.has(row.kind))
		return [
			moveRow(
				{
					id: row.id,
					month: row.month,
					from: row.fromEnvelopeId,
					to: row.toEnvelopeId,
					amountMinor: minor,
					kind: row.kind as "MOVE" | "COVER" | "UNASSIGN",
				},
				state.snapshot,
			),
		];
	return [
		{
			id: row.id,
			month: row.month,
			from: row.fromEnvelopeId,
			to: row.toEnvelopeId,
			minor,
			kind: row.kind as NewMovement["kind"],
			batchId: row.batchId,
			...(row.revertsId === null ? {} : { revertsId: row.revertsId }),
		},
	];
}
