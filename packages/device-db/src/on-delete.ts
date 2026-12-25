/**
 * What the database does with a row when the one it names is deleted. A module
 * of its own, without Prisma, for code that runs outside the device's bundle.
 */
import json from "./model-schema.json";

export type OnDelete = "Cascade" | "SetNull" | "Restrict" | "NoAction";

const KEYS_OF: Readonly<
	Record<string, { keys: { fields: string[]; onDelete: string }[] }>
> = json;

/** The rule of the foreign key on `column`; undefined for a column, or a table, that has none here. */
export const onDeleteOf = (
	table: string,
	column: string,
): OnDelete | undefined =>
	KEYS_OF[table]?.keys.find((key) => key.fields[0] === column)
		?.onDelete as OnDelete;
