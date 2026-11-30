import { FigurePass, readFiguresIn } from "@retrospend/domain/figures/registry";
import { describe, expect, it } from "vitest";
import { MemoryStore } from "./memory-store";
import { type Change, InvalidInputError } from "./port";
import { deviceFigures } from "./registry";
import {
	applySettings,
	applySyncPage,
	type WireCategory,
	type WireExpense,
} from "./sync-apply";

// PR0 of docs/roadmap/slice-k9-core.md: the expense path of the sync apply
// layer as it is today (ROWS.expenses and applySyncPage in sync-apply.ts), pinned
// so K9-core PR4, which applies vault records through the same functions,
// cannot change it unnoticed. These are characterization tests: they assert
// what the code does, including what nobody designed (no version guard, an
// opaque version that is never validated).
//
// Home is ARS in Buenos Aires, the clock is frozen at 2026-10-15 12:00 there
// (15:00Z), and the rate is ARS blue. By hand: USD 20 at blue 1,545 is ARS
// 30,900.00 (the home amount the row carries); in minor units USD 20.00 is
// 2,000 and ARS 500.50 is 50,050.

const NOW = new Date("2026-10-15T15:00:00.000Z");
const SETTINGS = {
	homeCurrency: "ARS",
	timeZone: "America/Argentina/Buenos_Aires",
	startDay: 1,
	hiddenProjectIds: [],
	defaultRateTypes: {},
};

// Every wire field set to its own value, so a mapping that swaps two fields or
// drops one shows. The wire carries five fields the row does not keep:
// createdAt, updatedAt (it becomes `version`), movedInAt, planBatchId and
// importFingerprint.
const wire = (id: string, over: Partial<WireExpense> = {}): WireExpense => ({
	id,
	title: "Title",
	amount: "20",
	currency: "USD",
	date: "2026-10-05T15:00:00.000Z",
	categoryId: null,
	amountInUSD: "20",
	exchangeRate: "1545",
	pricingSource: "MANUAL",
	location: "Location",
	description: "Description",
	status: "FINALIZED",
	isAmortizedParent: false,
	isAmortizedChild: false,
	parentId: null,
	amortizeMode: "INSTALLMENTS",
	keepInWealth: false,
	recurringTemplateId: null,
	budgetEnvelopeId: null,
	excludeFromAnalytics: false,
	direction: "OUT",
	entryKind: "STANDARD",
	inType: null,
	rateType: "blue",
	homeCurrency: "ARS",
	homeRate: "1545",
	homeAmount: "30900",
	createdAt: "2026-10-05T15:00:00.000Z",
	updatedAt: "2026-10-05T15:00:01.250Z",
	movedInAt: "2026-10-06T00:00:00.000Z",
	planBatchId: "batch1",
	importFingerprint: "fp1",
	...over,
});

const category = (id: string, kind: string): WireCategory =>
	({
		id,
		name: `Name ${id}`,
		color: "blue",
		icon: null,
		kind,
		excludeByDefault: false,
		version: 0,
	}) as WireCategory;

const none = { tombstones: [] };
const apply = (
	store: MemoryStore,
	fn: Parameters<MemoryStore["transaction"]>[0],
) => store.transaction(fn);
const expenses = (store: MemoryStore, items: WireExpense[]) =>
	apply(store, (tx) =>
		applySyncPage(tx, "expenses", { items, tombstones: [] }),
	);

async function spent(store: MemoryStore) {
	const registry = deviceFigures({ clock: () => NOW });
	const read = await readFiguresIn(
		store,
		[registry.get("spent")],
		{ userId: "u1" },
		new FigurePass(),
	);
	return read.get("spent");
}

describe("ROWS.expenses (sync-apply.ts:103-134)", () => {
	// Deleting or renaming any line of the mapping changes the row; adding a
	// wire field to it changes the key list. The USD row at blue is the money
	// vector: homeAmount is what the figure reads, not amount.
	it("keeps exactly 29 fields of the wire row, as the server sent them, and Spent reads the amount in its own currency, not the home amount", async () => {
		const store = new MemoryStore();
		await apply(store, (tx) => applySettings(tx, SETTINGS));
		await expenses(store, [wire("e1")]);
		const row = store.get("expenses", "e1");
		expect(row).toEqual({
			id: "e1",
			status: "FINALIZED",
			direction: "OUT",
			entryKind: "STANDARD",
			inType: null,
			isAmortizedParent: false,
			isAmortizedChild: false,
			parentId: null,
			amortizeMode: "INSTALLMENTS",
			keepInWealth: false,
			recurringTemplateId: null,
			budgetEnvelopeId: null,
			excludeFromAnalytics: false,
			categoryKind: null,
			categoryId: null,
			date: new Date("2026-10-05T15:00:00.000Z"),
			currency: "USD",
			amount: "20",
			amountInUSD: "20",
			homeCurrency: "ARS",
			homeAmount: "30900",
			title: "Title",
			description: "Description",
			location: "Location",
			pricingSource: "MANUAL",
			exchangeRate: "1545",
			rateType: "blue",
			homeRate: "1545",
			version: "2026-10-05T15:00:01.250Z",
		});
		expect(Object.keys(row ?? {})).toHaveLength(29);
		for (const dropped of [
			"createdAt",
			"updatedAt",
			"movedInAt",
			"planBatchId",
			"importFingerprint",
		])
			expect(row).not.toHaveProperty(dropped);
		// The row carries the home amount (20 USD x 1,545 = ARS 30,900.00), but
		// the Spent figure reads amount and currency: USD 20.00 is 2,000 minor,
		// and an ARS 500.50 expense beside it is its own line, 50,050 minor.
		expect(await spent(store)).toEqual([{ minor: 2_000, currency: "USD" }]);
		await expenses(store, [
			wire("e2", {
				amount: "500.50",
				currency: "ARS",
				homeAmount: "500.50",
				homeRate: "1",
				amountInUSD: "0.32",
				date: "2026-10-06T15:00:00.000Z",
			}),
		]);
		const lines = [...((await spent(store)) ?? [])].sort((a, b) =>
			a.currency.localeCompare(b.currency),
		);
		expect(lines).toEqual([
			{ minor: 50_050, currency: "ARS" },
			{ minor: 2_000, currency: "USD" },
		]);
	});

	// Two rows with opposite flags and distinct strings: a swap of two like-typed
	// fields in the mapping fails one of them.
	it("passes each flag, id and kind through to its own field", async () => {
		const store = new MemoryStore();
		await expenses(store, [
			wire("parent", {
				isAmortizedParent: true,
				isAmortizedChild: false,
				keepInWealth: false,
				excludeFromAnalytics: true,
				amortizeMode: "FIXED_PERIOD" as WireExpense["amortizeMode"],
				budgetEnvelopeId: "env1",
				recurringTemplateId: "tpl1",
				direction: "OUT",
				entryKind: "STANDARD",
				title: "P",
			}),
			wire("child", {
				isAmortizedParent: false,
				isAmortizedChild: true,
				parentId: "parent",
				keepInWealth: true,
				excludeFromAnalytics: false,
				direction: "IN",
				inType: "INCOME" as WireExpense["inType"],
				entryKind: "TRANSFER" as WireExpense["entryKind"],
				status: "PROJECTED" as WireExpense["status"],
				title: "C",
				description: null,
				location: null,
			}),
		]);
		expect(store.get("expenses", "parent")).toMatchObject({
			isAmortizedParent: true,
			isAmortizedChild: false,
			keepInWealth: false,
			excludeFromAnalytics: true,
			amortizeMode: "FIXED_PERIOD",
			budgetEnvelopeId: "env1",
			recurringTemplateId: "tpl1",
			parentId: null,
			title: "P",
		});
		expect(store.get("expenses", "child")).toMatchObject({
			isAmortizedParent: false,
			isAmortizedChild: true,
			parentId: "parent",
			keepInWealth: true,
			excludeFromAnalytics: false,
			direction: "IN",
			inType: "INCOME",
			entryKind: "TRANSFER",
			status: "PROJECTED",
			title: "C",
			description: null,
			location: null,
		});
	});
});

describe("categoryKind (reference.ts categoryKindOf, applied by ROWS.expenses and rederive)", () => {
	// Deleting `categoryKind: categoryKindOf(...)` in ROWS.expenses (:117) leaves
	// null for every row; deleting the categories branch of applySyncPage
	// (:249-252) leaves a late category unapplied.
	it("takes the kind of the category the store holds at apply time: EXPENSE, INCOME, or null for none and for one not pulled yet", async () => {
		const store = new MemoryStore();
		await apply(store, (tx) =>
			applySyncPage(tx, "categories", {
				items: [category("food", "EXPENSE"), category("pay", "INCOME")],
				...none,
			}),
		);
		await expenses(store, [
			wire("a", { categoryId: "food" }),
			wire("b", { categoryId: "pay" }),
			wire("c", { categoryId: null }),
			wire("d", { categoryId: "later" }),
		]);
		expect(
			["a", "b", "c", "d"].map((id) => store.get("expenses", id)?.categoryKind),
		).toEqual(["EXPENSE", "INCOME", null, null]);
	});

	it("rederive rewrites only the expenses that name a changed category, and only when the kind differs", async () => {
		const changes: Change[][] = [];
		const store = new MemoryStore({
			onCommit: (c) => {
				changes.push([...c]);
			},
		});
		await apply(store, (tx) =>
			applySyncPage(tx, "categories", {
				items: [category("c1", "EXPENSE"), category("c2", "EXPENSE")],
				...none,
			}),
		);
		await expenses(store, [
			wire("e1", { categoryId: "c1" }),
			wire("e2", { categoryId: "c2" }),
			wire("e3", { categoryId: null }),
		]);
		changes.length = 0;
		await apply(store, (tx) =>
			applySyncPage(tx, "categories", {
				items: [category("c1", "INCOME")],
				...none,
			}),
		);
		// One commit: the category and the one expense whose kind changed.
		expect(changes).toHaveLength(1);
		expect(changes[0]?.map((c) => `${c.table}:${c.id}`).sort()).toEqual([
			"categories:c1",
			"expenses:e1",
		]);
		expect(store.get("expenses", "e1")?.categoryKind).toBe("INCOME");
		expect(store.get("expenses", "e2")?.categoryKind).toBe("EXPENSE");
		expect(store.get("expenses", "e3")?.categoryKind).toBeNull();
	});
});

describe("the decimal and instant checks", () => {
	const BAD = ["1e3", "1,5", " 1", "+1", "1.", ".5", "", "NaN", "0x10"];
	const GOOD = ["0", "-0.5", "007", "12.500", "-0"];
	const COLUMNS = ["amount", "amountInUSD", "exchangeRate"] as const;
	const NULLABLE = ["homeAmount", "homeRate"] as const;

	// Deleting a `decimal(...)` wrapper of one column in ROWS.expenses lets that
	// column's bad text in: each column has its own case.
	it.each([...COLUMNS, ...NULLABLE])(
		"%s refuses every text that is not plain decimal, naming the expense and the field, and writes nothing of the page",
		async (column) => {
			const store = new MemoryStore();
			for (const bad of BAD) {
				const tx = await store.begin();
				const run = () =>
					applySyncPage(tx, "expenses", {
						items: [wire("ok"), wire("e1", { [column]: bad })],
						tombstones: [],
					});
				expect(run, `${column}=${JSON.stringify(bad)}`).toThrow(
					InvalidInputError,
				);
				expect(run, column).toThrow(`Expense e1 ${column} is not a decimal`);
				expect(tx.list("expenses")).toEqual([]);
				tx.rollback();
			}
		},
	);

	it.each([...COLUMNS, ...NULLABLE])(
		"%s keeps plain decimal text exactly as sent: leading zeros, a trailing zero and negative zero pass unchanged",
		async (column) => {
			const store = new MemoryStore();
			for (const good of GOOD) {
				await expenses(store, [wire("e1", { [column]: good })]);
				expect(store.get("expenses", "e1")?.[column]).toBe(good);
			}
		},
	);

	it("a missing amount is refused, a null home amount and home rate are kept as null", async () => {
		const store = new MemoryStore();
		const tx = await store.begin();
		expect(() =>
			applySyncPage(tx, "expenses", {
				items: [wire("e1", { amount: null as never })],
				tombstones: [],
			}),
		).toThrow(InvalidInputError);
		tx.rollback();
		await expenses(store, [wire("e2", { homeAmount: null, homeRate: null })]);
		expect(store.get("expenses", "e2")).toMatchObject({
			homeAmount: null,
			homeRate: null,
		});
	});

	// Deleting `instant(...)` on the date lets a text that is no date become an
	// Invalid Date row.
	it("refuses a date that is not a date, and never checks updatedAt: the version is the text as sent", async () => {
		const store = new MemoryStore();
		const tx = await store.begin();
		expect(() =>
			applySyncPage(tx, "expenses", {
				items: [wire("e1", { date: "yesterday" })],
				tombstones: [],
			}),
		).toThrow("Expense e1 date is not a date");
		tx.rollback();
		await expenses(store, [wire("e2", { updatedAt: "not a time at all" })]);
		expect(store.get("expenses", "e2")?.version).toBe("not a time at all");
	});
});

describe("row.version is the wire updatedAt, and nothing guards it (sync-apply.ts:133)", () => {
	// Replacing `version: w.updatedAt` with createdAt, or parsing it, fails.
	it("is updatedAt and not createdAt, whatever the two say", async () => {
		const store = new MemoryStore();
		await expenses(store, [
			wire("e1", {
				createdAt: "2026-01-01T00:00:00.000Z",
				updatedAt: "2026-10-05T15:00:01.250Z",
			}),
		]);
		expect(store.get("expenses", "e1")?.version).toBe(
			"2026-10-05T15:00:01.250Z",
		);
	});

	// Applying is by id and last write wins by arrival. K9-core PR4's
	// replacement rules (a lower version is refused) live above this layer
	// (vault_opened), because this one has none: an older copy overwrites a
	// newer one, and the version goes backward.
	it("a page with an older updatedAt overwrites a newer row, and the version and amount go back", async () => {
		const store = new MemoryStore();
		await expenses(store, [
			wire("e1", { amount: "30", updatedAt: "2026-10-09T10:00:00.000Z" }),
		]);
		await expenses(store, [
			wire("e1", { amount: "20", updatedAt: "2026-10-05T10:00:00.000Z" }),
		]);
		expect(store.get("expenses", "e1")).toMatchObject({
			amount: "20",
			version: "2026-10-05T10:00:00.000Z",
		});
	});

	it("a tombstone deletes the row whatever its version, and a page applied twice is one apply", async () => {
		const store = new MemoryStore();
		const page = { items: [wire("e1")], tombstones: [] };
		await apply(store, (tx) => applySyncPage(tx, "expenses", page));
		const once = store.list("expenses");
		await apply(store, (tx) => applySyncPage(tx, "expenses", page));
		expect(store.list("expenses")).toEqual(once);
		await apply(store, (tx) =>
			applySyncPage(tx, "expenses", { items: [], tombstones: [{ id: "e1" }] }),
		);
		expect(store.get("expenses", "e1")).toBeUndefined();
	});
});
