/**
 * The world of the sealed frozen value tests (frozen-sealed.test.ts,
 * frozen-sealed-threading.test.ts): the movement world (movement-test-world.ts)
 * with two foreign rows that have no booked value, and sealed records under the
 * real ids (`frozenValueId` under an AK subkey). Test help only.
 */
import {
	type FrozenValuePayload,
	frozenValueId,
	frozenValueIdKey,
	frozenValueRecord,
	type OpenedRecord,
} from "@retrospend/crypto";
import { createWebPrimitives } from "@retrospend/crypto/web";
import type { SealedFrozenValues } from "./frozen-sealed";
import { MemoryStore } from "./memory-store";
import { expenseRow, movementRow, movementWorld } from "./movement-test-world";
import type { TableRows } from "./port";

export const BOOK = "book";
export const KEY10 = "usd10|USD|10|10|2026-11-08|blue";
export const KEY20 = "usd20|USD|20|20|2026-11-09|blue";
export const KEY30 = "usd30|USD|30|30|2026-11-10|blue";
const at = (iso: string) => new Date(iso);

/** The id derivation and the sealed source builders, under a fixed id key. */
export async function sealedKit() {
	const p = await createWebPrimitives();
	const idKey = frozenValueIdKey(p, new Uint8Array(32).fill(7));
	const idOf = (bookId: string, key: string) =>
		frozenValueId(p, idKey, bookId, key);
	const sealedOf = (
		records: [string, OpenedRecord][],
		present: string[] = [],
	): SealedFrozenValues => ({
		idOf,
		records: records.map(([recordId, opened]) => ({ recordId, opened })),
		present: new Set(present),
	});
	return { idOf, sealedOf };
}

export const payload = (
	key: string,
	minor: number,
	o: Partial<FrozenValuePayload> = {},
): FrozenValuePayload => ({
	bookId: BOOK,
	key,
	minor,
	approximate: false,
	rateDate: "2026-10-01",
	...o,
});
export const opened = (pl: FrozenValuePayload): OpenedRecord => ({
	schemaVersion: 1,
	record: frozenValueRecord(pl),
});

export const foreign = (id: string, amount: string, day: string) =>
	expenseRow(id, {
		currency: "USD",
		amount,
		amountInUSD: amount,
		date: at(`${day}T15:00:00Z`),
	});

/**
 * The rows: usd10 and usd20 added, the snapshot optionally holding usd10's
 * value, and `assigned` minor units (ARS) assigned to Dining so its Left is
 * positive and moves with the values.
 */
export function worldRows(
	o: {
		snapshot?: number;
		rate?: string;
		rateDate?: string;
		assigned?: string;
	} = {},
) {
	const rows = movementWorld({
		movements:
			o.assigned === undefined
				? []
				: [
						movementRow("assigned", {
							toEnvelopeId: "dining",
							amount: o.assigned,
						}),
					],
		expenses: [
			foreign("usd10", "10", "2026-11-08"),
			foreign("usd20", "20", "2026-11-09"),
		],
	});
	const snap = rows.budgetSnapshot[0] as TableRows["budgetSnapshot"];
	rows.budgetSnapshot = [
		{
			...snap,
			frozen:
				o.snapshot === undefined
					? []
					: [{ key: KEY10, minor: o.snapshot, approximate: false }],
		},
	];
	rows.rates = rows.rates.map((r) => ({
		...r,
		rate: r.type === "blue" && o.rate ? o.rate : r.rate,
		date: o.rateDate ? at(`${o.rateDate}T00:00:00Z`) : r.date,
	}));
	return rows;
}

export const world = (o: Parameters<typeof worldRows>[0] = {}) =>
	new MemoryStore({ rows: worldRows(o) });
