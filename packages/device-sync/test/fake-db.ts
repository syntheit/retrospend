/** The phone's database as the app gives it to this package, and a stored row as it carries one. */
import * as deviceDb from "@retrospend/device-db";
import type { FullRow } from "../src/types";

export { createDeviceDb as newDeviceDb } from "@retrospend/device-db";

export const fullRow = (table: string, row: deviceDb.Row): FullRow["row"] =>
	deviceDb.fullRow(table, row).row;

/** A stored row for a test that names only the columns it cares about; the rest are the schema's defaults. */
export function wholeRow(
	table: string,
	columns: { id: string } & FullRow["row"],
): FullRow {
	const rest = Object.entries(deviceDb.modelOf(table).fields).map(
		([name, field]) => [
			name,
			field.default?.value ??
				(field.type === "DateTime" && !field.optional
					? "1970-01-01T00:00:00.000Z"
					: field.list
						? []
						: null),
		],
	);
	return {
		table,
		id: columns.id,
		row: { ...Object.fromEntries(rest), ...columns },
	};
}
