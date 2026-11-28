/**
 * The device's movement rows held to the server's, for the conformance test
 * (src/server/services/__tests__/movement-conformance.pg.test.ts, which runs
 * each step through the real v1 route and reads the rows back as a device
 * store). Every column the engine keeps is compared (movement-columns.ts),
 * decimals by value; a row on one side only is a line too.
 */
import { MOVEMENT_COLUMNS } from "./movement-columns";
import type { Reader } from "./port";
import { differing } from "./wealth-columns";

/** The differences as `budgetMovements id: column, column` lines; empty when equal. */
export function differingMovementRows(
	device: Reader,
	server: Reader,
): string[] {
	const lines: string[] = [];
	const other = new Map(server.list("budgetMovements").map((r) => [r.id, r]));
	for (const row of device.list("budgetMovements")) {
		const match = other.get(row.id);
		if (!match) lines.push(`budgetMovements ${row.id}: only on the device`);
		else {
			const fields = differing(MOVEMENT_COLUMNS, row, match);
			if (fields.length > 0)
				lines.push(`budgetMovements ${row.id}: ${fields.join(", ")}`);
		}
		other.delete(row.id);
	}
	for (const id of other.keys())
		lines.push(`budgetMovements ${id}: only on the server`);
	return lines;
}
