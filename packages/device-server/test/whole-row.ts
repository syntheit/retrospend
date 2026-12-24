/** A stored row for a test that names only the columns it cares about; the rest are the schema's defaults. */
import { modelOf } from "@retrospend/device-db";
import type { FullRow } from "../src/types";

const EPOCH = "1970-01-01T00:00:00.000Z";

export function wholeRow(
	table: string,
	columns: { id: string } & FullRow["row"],
): FullRow {
	const { fields } = modelOf(table);
	const rest = Object.entries(fields).map(([name, field]) => [
		name,
		field.default?.value ??
			(field.type === "DateTime" && !field.optional
				? EPOCH
				: field.list
					? []
					: null),
	]);
	const unknown = Object.keys(columns).filter((name) => !fields[name]);
	if (unknown.length > 0) throw new Error(`${table} has no ${unknown}`);
	return {
		table,
		id: columns.id,
		row: { ...Object.fromEntries(rest), ...columns },
	};
}
