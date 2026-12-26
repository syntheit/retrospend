// What a screen reads while this phone cannot read some records: the rows that
// are left, made to hold together the way they would be handed back without the
// lost ones (without-lost.ts). The server's code counts on a movement's
// envelope and a budget's default one to be there, and stops without them.
//
// None of the changes made to the rows here may be written down: a lost record
// may be back tomorrow, and the rows that name it must still do so. Nor may what
// was computed over them, unless the person gave the lost ones up (left.ts).
import {
	SEALED_COLUMNS,
	SEALED_COLUMNS_MODELS,
	SEALED_FILE_MODELS,
	SEALED_MODELS,
} from "@retrospend/api-contract/protection-inventory";
import {
	recordKey,
	toWireRow,
	type WireRecord,
} from "@retrospend/api-contract/protection-rows";
import { sharedLinkOf } from "@retrospend/api-contract/protection-shared-links";
import type {
	DeviceDb,
	FullRow,
	RowEdits,
} from "@retrospend/device-sync/types";
import {
	parseRateDefaults,
	preferredRateType,
} from "@retrospend/domain/rate-booking";
import { cutLoose } from "./without-lost";

const nameOf = (record: WireRecord) => JSON.stringify(recordKey(record));

/** What to change in `db` before it is read. */
export function holdTogether(
	db: Pick<DeviceDb, "all">,
	{ userId, defaultName }: { userId: string; defaultName: string },
): RowEdits {
	const stored = new Map<string, FullRow>();
	const records: WireRecord[] = [];
	const add = (record: WireRecord | null, row: FullRow) => {
		if (!record) return;
		stored.set(nameOf(record), row);
		records.push(record);
	};
	for (const table of [...SEALED_MODELS, ...SEALED_FILE_MODELS])
		for (const row of db.all(table))
			add({ table, row: toWireRow(table, row.row) }, row);
	for (const table of SEALED_COLUMNS_MODELS)
		for (const row of db.all(table)) add(sharedLinkOf(table, row.row), row);

	const own = db.all("User").find(({ id }) => id === userId);
	const saved = parseRateDefaults(own?.row.defaultRateTypes);
	const left = new Map(
		cutLoose(records, {
			userId,
			rateTypeOf: (currency) =>
				preferredRateType(currency, saved) ?? "official",
			defaultName,
		}).rows.map((record) => [nameOf(record), record]),
	);

	const edits: RowEdits = { put: [], drop: [], made: [] };
	const given = new Map(records.map((record) => [nameOf(record), record]));
	for (const [name, row] of stored) {
		const now = left.get(name);
		if (now === given.get(name)) continue;
		const { table, id } = row;
		if (now) edits.put.push({ ...row, row: { ...row.row, ...now.row } });
		else if (!Object.hasOwn(SEALED_COLUMNS, table))
			edits.drop.push({ table, id });
		// The row is there for others too: only what was the person's own goes.
		else {
			const { cleared } = SEALED_COLUMNS[table as keyof typeof SEALED_COLUMNS];
			edits.put.push({ ...row, row: { ...row.row, ...cleared } });
		}
	}
	for (const [name, { table, row }] of left)
		if (!stored.has(name) && table !== "User") {
			const made = { table, id: String(row.id), row };
			edits.put.push(made);
			edits.made.push(made);
		}
	return edits;
}
