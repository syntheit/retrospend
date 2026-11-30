/**
 * Sealed frozen values on a device (PR2 of slice-sealed-frozen-values.md): the
 * precedence sealed, then the snapshot's, then fresh; the open-time check; the
 * upload set. The ids are the real ones (`frozenValueId` under an AK subkey).
 *
 * The book is ARS, Buenos Aires (UTC-3), the month from the 5th, valued at blue
 * (1 USD = 1,500 ARS, dated 2026-10-01), the clock 2026-11-14T15:00Z, as in
 * movement-test-world.ts, where Dining spent 4,450,000 minor (ARS 30,000.00
 * plus USD 10 booked at ARS 14,500.00) and Dining left is -4,450,000. Added rows:
 *   usd10  USD 10 on Nov 8, no booked value
 *   usd20  USD 20 on Nov 9, no booked value
 * and the three values usd10 can be given, in ARS minor units:
 *   fresh at blue 1,500        = 15,000.00 = 1,500,000
 *   the snapshot's (server)    = 14,000.00 = 1,400,000
 *   sealed                     = 13,500.00 = 1,350,000
 * so Dining left is -(4,450,000 + value): -5,950,000 fresh, -5,850,000 from the
 * snapshot, -5,800,000 sealed. usd20 is fresh at 20 x 1,500 = 30,000.00 = 3,000,000.
 */
import {
	type FrozenValuePayload,
	frozenValueId,
	frozenValueIdKey,
	frozenValueRecord,
	type OpenedRecord,
	type Primitives,
} from "@retrospend/crypto";
import { createWebPrimitives } from "@retrospend/crypto/web";
import { computeBook } from "@retrospend/domain/envelope/engine";
import { loadBookFrom } from "@retrospend/domain/envelope/load-book";
import type { FreshValue } from "@retrospend/domain/envelope/valuer";
import { beforeAll, describe, expect, it } from "vitest";
import { storeBookSource } from "./budget-source";
import {
	collectFrozenUploads,
	type SealedFrozenValues,
	sealedFrozenOf,
} from "./frozen-sealed";
import { deviceFrozenUploads } from "./frozen-uploads";
import { MemoryStore } from "./memory-store";
import {
	expenseRow,
	movementWorld,
	NOW,
	THIS,
	USER,
} from "./movement-test-world";
import type { TableRows } from "./port";

const BOOK = "book";
const KEY10 = "usd10|USD|10|10|2026-11-08|blue";
const KEY20 = "usd20|USD|20|20|2026-11-09|blue";
const KEY30 = "usd30|USD|30|30|2026-11-10|blue";
const at = (iso: string) => new Date(iso);

let p: Primitives;
let sealedOf: (
	records: [string, OpenedRecord][],
	present?: string[],
) => SealedFrozenValues;
let idOf: (bookId: string, key: string) => string;
beforeAll(async () => {
	p = await createWebPrimitives();
	const idKey = frozenValueIdKey(p, new Uint8Array(32).fill(7));
	idOf = (bookId, key) => frozenValueId(p, idKey, bookId, key);
	sealedOf = (records, present = []) => ({
		idOf,
		records: records.map(([recordId, opened]) => ({ recordId, opened })),
		present: new Set(present),
	});
});

const payload = (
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
const opened = (pl: FrozenValuePayload): OpenedRecord => ({
	schemaVersion: 1,
	record: frozenValueRecord(pl),
});
/** A record stored under the id the device derives for (BOOK, key), holding `pl`. */
const stored = (
	key: string,
	pl: FrozenValuePayload,
): [string, OpenedRecord] => [idOf(BOOK, key), opened(pl)];

const foreign = (id: string, amount: string, day: string) =>
	expenseRow(id, {
		currency: "USD",
		amount,
		amountInUSD: amount,
		date: at(`${day}T15:00:00Z`),
	});

function world(
	o: { snapshot?: number; rate?: string; rateDate?: string } = {},
) {
	const rows = movementWorld({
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
	return new MemoryStore({ rows });
}

async function read(store: MemoryStore, sealed?: SealedFrozenValues) {
	const load = await loadBookFrom(
		storeBookSource(store, { userId: USER, sealed }),
		{
			now: NOW,
		},
	);
	if (!load) throw new Error("no book");
	const state = computeBook(load.loaded.input);
	const left = (id: string) =>
		state.month(THIS).envelopes.get(id)?.left as number;
	return {
		dining: left("dining"),
		fresh: load.fresh,
		approximate: load.loaded.valuer.approximate,
		missing: load.loaded.valuer.missingRates,
		valuerFresh: load.loaded.valuer.fresh,
	};
}

// usd20 is always fresh here (3,000,000), so Dining left is lowered by it too.
const USD20 = 3_000_000;

describe("a row is valued from its sealed value, then the snapshot's, then fresh", () => {
	it("values fresh when nothing is kept", async () => {
		const r = await read(world());
		expect(r.dining).toBe(-(4_450_000 + 1_500_000 + USD20));
		expect(r.fresh.map((f) => f.key)).toEqual([KEY10, KEY20]);
	});

	it("takes the snapshot's value over a fresh one", async () => {
		const r = await read(world({ snapshot: 1_400_000 }), sealedOf([]));
		expect(r.dining).toBe(-(4_450_000 + 1_400_000 + USD20));
		expect(r.fresh.map((f) => f.key)).toEqual([KEY20]);
	});

	it("takes the sealed value over the snapshot's and a fresh one", async () => {
		const sealed = sealedOf([stored(KEY10, payload(KEY10, 1_350_000))]);
		const r = await read(world({ snapshot: 1_400_000 }), sealed);
		expect(r.dining).toBe(-(4_450_000 + 1_350_000 + USD20));
		expect(r.fresh.map((f) => f.key)).toEqual([KEY20]);
	});

	it("takes the sealed value where there is no snapshot value", async () => {
		const sealed = sealedOf([stored(KEY10, payload(KEY10, 1_350_000))]);
		const r = await read(world(), sealed);
		expect(r.dining).toBe(-(4_450_000 + 1_350_000 + USD20));
	});

	// Write-once (decision 5): the rate moved to 1,800 since, which would value
	// usd10 at 1,800,000 and usd20 at 3,600,000. The sealed row keeps its value.
	it("keeps a sealed value when the rate moved", async () => {
		const sealed = sealedOf([stored(KEY10, payload(KEY10, 1_350_000))]);
		const r = await read(world({ rate: "1800" }), sealed);
		expect(r.dining).toBe(-(4_450_000 + 1_350_000 + 3_600_000));
		expect(r.fresh.find((f) => f.key === KEY10)).toBeUndefined();
	});

	it("lists a sealed approximate value as approximate", async () => {
		const sealed = sealedOf([
			stored(KEY10, payload(KEY10, 1_350_000, { approximate: true })),
		]);
		const r = await read(world(), sealed);
		expect(r.approximate).toEqual([{ rowId: "usd10", date: "2026-11-08" }]);
	});
});

describe("a sealed record that is not for this book and key is missing", () => {
	it("ignores a record for another book", async () => {
		const sealed = sealedOf([
			stored(KEY10, payload(KEY10, 1_350_000, { bookId: "other" })),
		]);
		const r = await read(world({ snapshot: 1_400_000 }), sealed);
		// The snapshot's value stands.
		expect(r.dining).toBe(-(4_450_000 + 1_400_000 + USD20));
		const none = await read(world(), sealed);
		// No snapshot value: fresh.
		expect(none.dining).toBe(-(4_450_000 + 1_500_000 + USD20));
		expect(none.fresh.map((f) => f.key)).toEqual([KEY10, KEY20]);
	});

	// The id is the one for KEY10 but the payload says KEY20: it is not the
	// value of either row.
	it("ignores a record stored under another key's id", async () => {
		const sealed = sealedOf([
			[idOf(BOOK, KEY10), opened(payload(KEY20, 2_000_000))],
		]);
		const r = await read(world(), sealed);
		expect(r.dining).toBe(-(4_450_000 + 1_500_000 + USD20));
		expect(sealedFrozenOf(sealed, BOOK).size).toBe(0);
	});

	it("ignores a record of another schema version or a malformed one", async () => {
		const good = opened(payload(KEY10, 1_350_000));
		const sealed = sealedOf([
			[idOf(BOOK, KEY10), { ...good, schemaVersion: 2 }],
			[
				idOf(BOOK, KEY20),
				{
					schemaVersion: 1,
					record: { ...good.record, key: KEY20, minor: 1.5 },
				},
			],
		]);
		expect(sealedFrozenOf(sealed, BOOK).size).toBe(0);
		expect((await read(world(), sealed)).dining).toBe(
			-(4_450_000 + 1_500_000 + USD20),
		);
	});

	it("ignores every record when the id derivation refuses", () => {
		const sealed: SealedFrozenValues = {
			idOf: () => {
				throw new Error("refused");
			},
			records: [
				{ recordId: idOf(BOOK, KEY10), opened: opened(payload(KEY10, 1)) },
			],
			present: new Set(),
		};
		expect(sealedFrozenOf(sealed, BOOK).size).toBe(0);
	});
});

describe("the upload set", () => {
	const fresh = (key: string, o: Partial<FreshValue> = {}): FreshValue => ({
		key,
		source: "own",
		minor: 100,
		approximate: false,
		rateDate: "2026-10-01",
		...o,
	});

	it("holds own rows only, never a share's or a split event's", () => {
		const out = collectFrozenUploads(
			[
				fresh("b-own"),
				fresh("a-share", { source: "share" }),
				fresh("c-split", { source: "splitEvent" }),
			],
			BOOK,
			sealedOf([]),
		);
		expect(out.map((u) => u.payload.key)).toEqual(["b-own"]);
	});

	it("skips a missing value", () => {
		const missing = [
			fresh("a-null", { minor: null as unknown as number }),
			fresh("b-nan", { minor: Number.NaN }),
			fresh("c-fraction", { minor: 1.5 }),
			fresh("d-ok", { minor: 0 }),
		];
		const out = collectFrozenUploads(missing, BOOK, sealedOf([]));
		expect(out.map((u) => u.payload.key)).toEqual(["d-ok"]);
	});

	it("skips a key whose record is already in the vault: opened, wrong-book or unopenable", () => {
		const sealed = sealedOf(
			[
				stored("a-sealed", payload("a-sealed", 5)),
				// Present but unreadable (another book): still not ours to replace.
				stored("b-bad", payload("b-bad", 6, { bookId: "other" })),
			],
			[idOf(BOOK, "d-unopenable")],
		);
		const out = collectFrozenUploads(
			[
				fresh("a-sealed"),
				fresh("b-bad"),
				fresh("c-new"),
				fresh("d-unopenable"),
			],
			BOOK,
			sealed,
		);
		expect(out.map((u) => u.payload.key)).toEqual(["c-new"]);
	});

	it("carries the record id, approximate and rateDate, once per key, in key order", () => {
		const out = collectFrozenUploads(
			[
				fresh("z-late", { minor: 3 }),
				fresh("m-near", {
					minor: 2,
					approximate: true,
					rateDate: "2026-11-12",
				}),
				fresh("m-near", { minor: 99 }),
				fresh("a-first", { minor: 1, rateDate: null }),
			],
			BOOK,
			sealedOf([]),
		);
		expect(out).toEqual([
			{
				id: idOf(BOOK, "a-first"),
				payload: payload("a-first", 1, { rateDate: null }),
			},
			{
				id: idOf(BOOK, "m-near"),
				payload: payload("m-near", 2, {
					approximate: true,
					rateDate: "2026-11-12",
				}),
			},
			{ id: idOf(BOOK, "z-late"), payload: payload("z-late", 3) },
		]);
		// Each is something frozenValueRecord accepts.
		for (const u of out)
			expect(() => frozenValueRecord(u.payload)).not.toThrow();
	});

	it("reads the device's own fresh values: sealed and unreadable-present keys are left out", async () => {
		const rows = movementWorld({
			expenses: [
				foreign("usd10", "10", "2026-11-08"),
				foreign("usd20", "20", "2026-11-09"),
				foreign("usd30", "30", "2026-11-10"),
			],
		});
		const store = new MemoryStore({ rows });
		const sealed = sealedOf([
			stored(KEY10, payload(KEY10, 1_350_000)),
			stored(KEY30, payload(KEY30, 1, { bookId: "other" })),
		]);
		const out = await deviceFrozenUploads(store, USER, NOW, () => sealed);
		// usd20 at 20 x 1,500 = 30,000.00; the rate is dated 2026-10-01, on or before the row.
		expect(out).toEqual([
			{ id: idOf(BOOK, KEY20), payload: payload(KEY20, 3_000_000) },
		]);
	});

	it("leaves out a row whose record is in the vault but did not open", async () => {
		const out = await deviceFrozenUploads(
			world(),
			USER,
			NOW,
			() => sealedOf([], [idOf(BOOK, KEY10)]),
		);
		expect(out.map((u) => u.payload.key)).toEqual([KEY20]);
	});

	it("flags a value made at the nearest rate, with that rate's date", async () => {
		// The only rate is dated Nov 12, after both rows: approximate, at 1,500.
		const store = world({ rateDate: "2026-11-12" });
		const out = await deviceFrozenUploads(store, USER, NOW, () => sealedOf([]));
		expect(out).toEqual([
			{
				id: idOf(BOOK, KEY10),
				payload: payload(KEY10, 1_500_000, {
					approximate: true,
					rateDate: "2026-11-12",
				}),
			},
			{
				id: idOf(BOOK, KEY20),
				payload: payload(KEY20, 3_000_000, {
					approximate: true,
					rateDate: "2026-11-12",
				}),
			},
		]);
	});

	it("is empty without a book, and never holds a row the snapshot already keeps", async () => {
		const none = new MemoryStore({
			rows: { ...movementWorld(), budgetBooks: [] },
		});
		expect(await deviceFrozenUploads(none, USER, NOW, () => sealedOf([]))).toEqual(
			[],
		);
		const out = await deviceFrozenUploads(
			world({ snapshot: 1_400_000 }),
			USER,
			NOW,
			() => sealedOf([]),
		);
		expect(out.map((u) => u.payload.key)).toEqual([KEY20]);
	});
});

describe("with no sealed values the reads are as before", () => {
	// movementWorld as it is: Dining spent 4,450,000, left -4,450,000, nothing
	// foreign unbooked, so nothing is fresh.
	it("matches the source without the option, on the shared fixture", async () => {
		const store = new MemoryStore({ rows: movementWorld() });
		const before = await read(store);
		const withEmpty = await read(store, sealedOf([]));
		expect(before.dining).toBe(-4_450_000);
		expect(withEmpty).toEqual(before);
	});

	it("matches the source without the option, with foreign rows and a snapshot value", async () => {
		const store = world({ snapshot: 1_400_000 });
		const before = await read(store);
		expect(await read(store, sealedOf([]))).toEqual(before);
	});
});

describe("device against server", () => {
	// The server kept 1,400,000 for usd10 (the snapshot). A device holding the
	// same value sealed, and no snapshot value, reads the same figures.
	it("reads the same figures when the sealed value is the server's", async () => {
		const server = await read(world({ snapshot: 1_400_000 }));
		const sealed = sealedOf([stored(KEY10, payload(KEY10, 1_400_000))]);
		const device = await read(world(), sealed);
		expect(device.dining).toBe(-(4_450_000 + 1_400_000 + USD20));
		expect(device).toEqual(server);
	});
});
