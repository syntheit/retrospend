/**
 * The device's envelope rows held to the server's, for the conformance test
 * (src/server/services/__tests__/envelope-edit-conformance.pg.test.ts, which
 * runs each step through the real v1 route and reads the rows back as a device
 * store). Every column the engine keeps is compared (envelope-columns.ts),
 * decimals by value, the version included (the device's placeholder follows
 * the same count); a row on one side only is a line too.
 */
import { ENVELOPE_COLUMNS } from "./envelope-columns";
import type { Reader } from "./port";
import { differing } from "./wealth-columns";

/** The differences as `envelopes id: column, column` lines; empty when equal. */
export function differingEnvelopeRows(
	device: Reader,
	server: Reader,
): string[] {
	const lines: string[] = [];
	const other = new Map(server.list("envelopes").map((r) => [r.id, r]));
	for (const row of device.list("envelopes")) {
		const match = other.get(row.id);
		if (!match) lines.push(`envelopes ${row.id}: only on the device`);
		else {
			const fields = differing(ENVELOPE_COLUMNS, row, match);
			if (fields.length > 0)
				lines.push(`envelopes ${row.id}: ${fields.join(", ")}`);
		}
		other.delete(row.id);
	}
	for (const id of other.keys())
		lines.push(`envelopes ${id}: only on the server`);
	return lines;
}
