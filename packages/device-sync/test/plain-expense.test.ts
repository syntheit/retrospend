import {
	recordSpec,
	SEALED_COLUMNS_MODELS,
	SEALED_MODELS,
} from "@retrospend/api-contract/protection-inventory";
import { describe, expect, it } from "vitest";
import { EDITS } from "../src/edits";
import {
	amountsOf,
	comesApart,
	createOf,
	type ExpenseNow,
	isExactly,
	isKeptIn,
	isPlainNow,
	type NotPlain,
	type PlainExpense,
	plainExpenseOf,
	updateOf,
} from "../src/plain-expense";
import type { SetAsideRow } from "../src/types";

type Row = Record<string, unknown>;
const ZONE = "America/Argentina/Buenos_Aires";
const HERE = { zone: ZONE, home: "ARS" };

/** 100 USD at the blue rate of 1,400 pesos, on December 2 in Buenos Aires. */
const DINNER: Row = {
	id: "e1",
	userId: "u1",
	title: "Dinner",
	amount: "100",
	currency: "USD",
	date: "2026-12-02T03:00:00.000Z",
	categoryId: "c1",
	amountInUSD: "100",
	exchangeRate: "1",
	pricingSource: "MANUAL",
	location: "Palermo",
	description: "With Ana",
	status: "FINALIZED",
	createdAt: "2026-12-02T15:00:00.000Z",
	updatedAt: "2026-12-02T15:00:00.000Z",
	isAmortizedParent: false,
	isAmortizedChild: false,
	parentId: null,
	recurringTemplateId: null,
	excludeFromAnalytics: true,
	direction: "OUT",
	entryKind: "STANDARD",
	inType: null,
	amortizeMode: "INSTALLMENTS",
	keepInWealth: false,
	budgetEnvelopeId: null,
	movedInAt: null,
	planBatchId: null,
	rateType: "blue",
	homeCurrency: "ARS",
	homeRate: "1400",
	homeAmount: "140000",
	importFingerprint: null,
};
const added = (over: Row = {}): SetAsideRow => ({
	record: "Expense:e1",
	table: "Expense",
	rowId: "e1",
	change: "added",
	mine: { ...DINNER, ...over },
	was: null,
	madeAt: [""],
});
const edited = (to: Row, was: Row = {}, columns = Object.keys(to)) => ({
	...added({ ...was, ...to }),
	change: "edited" as const,
	was: { ...DINNER, ...was },
	columns,
});
const other = (table: string, row: Row = {}): SetAsideRow => ({
	...added(),
	table: table as "Expense",
	rowId: "x",
	mine: { id: "x", ...row },
});
const plain = (row: SetAsideRow): PlainExpense => {
	const said = plainExpenseOf({ rows: [row] });
	if (!said.ok) throw new Error(said.why);
	return said.expense;
};
/** The server's row, as its route answers it. */
const now = (over: Partial<ExpenseNow> = {}): ExpenseNow => ({
	id: "e1",
	kind: "expense",
	title: "Dinner",
	amount: { minor: 10_000, currency: "USD" },
	rateType: "blue",
	date: "2026-12-02",
	categoryId: "c1",
	location: "Palermo",
	description: "With Ana",
	amortizeOver: null,
	excludeFromAnalytics: true,
	updatedAt: "2026-12-02T15:00:00.000Z",
	...over,
});

it("the row of these tests has every column there is", () => {
	expect(Object.keys(DINNER).sort()).toEqual(
		Object.keys(recordSpec("Expense").columns).sort(),
	);
});

describe("a choice that may be kept while protection is off", () => {
	it.each<[string, SetAsideRow[]]>([
		["a new expense", [added()]],
		["one in the home currency", [added({ currency: "ARS", rateType: null })]],
		["another title", [edited({ title: "Supper" })]],
		["another amount", [edited({ amount: "150" })]],
		[
			"another amount, with what the phone booked for it",
			[edited({ amount: "150", amountInUSD: "150", homeAmount: "210000" })],
		],
		[
			"a new title of a post of a recurring expense",
			[edited({ title: "Supper" }, { recurringTemplateId: "t1" })],
		],
		[
			"a new title of an old expense whose rate has no name",
			[edited({ title: "Supper" }, { rateType: null })],
		],
		[
			"with a frozen value of a budget, which is made again",
			[added(), other("BudgetRowValue")],
		],
	])("%s", (_, rows) => {
		expect(plainExpenseOf({ rows })).toMatchObject({ ok: true });
	});
});

describe("a choice that stays a file, and why", () => {
	const twice = [added(), { ...added({ id: "e2" }), rowId: "e2" }];
	it.each<[NotPlain, string, SetAsideRow[]]>([
		["no_copy", "nothing", []],
		["no_copy", "a row nobody has", [{ ...added(), mine: null }]],
		["no_copy", "a row of another id", [added({ id: "e2" })]],
		[
			"no_copy",
			"an edit of nothing",
			[{ ...edited({ title: "" }), was: null }],
		],
		[
			"no_copy",
			"an edit that does not say of what",
			[{ ...edited({ title: "Supper" }), columns: undefined }],
		],
		[
			"deletion",
			"a deletion",
			[{ ...added(), change: "removed", mine: null, was: DINNER }],
		],
		["account", "with the leg in its account", [added(), other("AccountLeg")]],
		["account", "a transfer and its fee", [added(), other("Transfer")]],
		["account", "an account", [other("AssetAccount")]],
		["shared", "with a share", [added(), other("SplitParticipant")]],
		["shared", "a link to a shared expense", [other("SharedTransaction")]],
		["several", "two expenses", twice],
		["several", "with its new category", [added(), other("Category")]],
		["other_record", "a category", [other("Category")]],
		["money_in", "an income", [added({ direction: "IN", inType: "INCOME" })]],
		[
			"money_in",
			"a new title of a refund",
			[edited({ title: "Back" }, { direction: "IN", inType: "REFUND" })],
		],
		["money_in", "by its direction alone", [added({ direction: "IN" })]],
		["money_in", "by its kind alone", [added({ inType: "REFUND" })]],
		[
			"money_in",
			"one that was money in, though nothing says that this changed",
			[
				{
					...edited({ title: "Supper" }),
					was: { ...DINNER, direction: "IN" },
				},
			],
		],
		["not_spending", "an adjustment", [added({ entryKind: "ADJUSTMENT" })]],
		["draft", "a draft", [added({ status: "DRAFT" })]],
		["spread", "a spread expense", [added({ isAmortizedParent: true })]],
		[
			"spread",
			"a new title of a spread expense",
			[edited({ title: "Rent" }, { isAmortizedParent: true })],
		],
		["spread", "a part of one", [added({ isAmortizedChild: true })]],
		["spread", "a part, by its whole", [added({ parentId: "e0" })]],
		["spread", "only for reports", [added({ amortizeMode: "REPORTS_ONLY" })]],
		["recurring", "a post", [added({ recurringTemplateId: "t1" })]],
		["envelope", "charged to an envelope", [added({ budgetEnvelopeId: "v" })]],
		["moved_in", "kept in Wealth", [added({ keepInWealth: true })]],
		["moved_in", "moved in", [added({ movedInAt: DINNER.date })]],
		["plan", "of a plan", [added({ planBatchId: "b1" })]],
		["import", "of an import", [added({ importFingerprint: "f1" })]],
		["typed_rate", "at a typed rate", [added({ rateType: "custom" })]],
		[
			"typed_rate",
			"a new title of one at a typed rate",
			[edited({ title: "Supper" }, { rateType: "custom" })],
		],
		[
			"typed_rate",
			"one that had a typed rate",
			[edited({ rateType: "blue" }, { rateType: "custom" })],
		],
		["unnamed_rate", "a rate without a name", [added({ rateType: null })]],
		[
			"unnamed_rate",
			"another currency, at a rate without a name",
			[edited({ currency: "EUR", rateType: null })],
		],
		[
			"unnamed_rate",
			"a rate that lost its name",
			[edited({ rateType: null }, { currency: "ARS" })],
		],
		[
			"other_change",
			"another envelope",
			[edited({ title: "Supper", budgetEnvelopeId: "v" })],
		],
		["other_change", "no field of the form", [edited({ homeRate: "1500" })]],
		["other_change", "nothing", [edited({}, {}, [])]],
		[
			"other_change",
			"a column of a newer app",
			[edited({ title: "Supper" }, {}, ["title", "tax"])],
		],
		["unknown_column", "a row with a column more", [added({ tax: "1" })]],
		[
			"unknown_column",
			"a row with a column less",
			[
				{
					...added(),
					mine: Object.fromEntries(
						Object.entries(DINNER).filter(([c]) => c !== "location"),
					),
				},
			],
		],
		[
			"unknown_column",
			"a column in the place of another",
			[
				{
					...added({ tax: null }),
					mine: Object.fromEntries(
						Object.entries({ ...DINNER, tax: null }).filter(
							([c]) => c !== "location",
						),
					),
				},
			],
		],
	])("%s: %s", (why, _, rows) => {
		expect(plainExpenseOf({ rows })).toEqual({ ok: false, why });
	});

	it("account: what it knows of an account, though the leg is not in it", () => {
		const copy = {
			...{ account: "a1", part: "0", server: "0" },
			...{ balance: "0", units: "0" },
		};
		expect(plainExpenseOf({ rows: [added()], counts: [copy] })).toEqual({
			ok: false,
			why: "account",
		});
		expect(plainExpenseOf({ rows: [added()], counts: [] }).ok).toBe(true);
	});

	it("any other table by itself or beside an expense, whatever it is called", () => {
		for (const table of [...SEALED_MODELS, ...SEALED_COLUMNS_MODELS, "Tax"]) {
			if (table === "Expense" || table === "BudgetRowValue") continue;
			if (table === "MonthClose") continue;
			expect(plainExpenseOf({ rows: [other(table)] }).ok, table).toBe(false);
			const both = [added(), other(table)];
			expect(plainExpenseOf({ rows: both }).ok, table).toBe(false);
		}
	});
});

it("the form of an update has a field of the same name for each column that is said", () => {
	const { fields } = EDITS["expenses.update"] as (typeof EDITS)[string];
	const said = Object.keys(fields).filter(
		(name) =>
			plainExpenseOf({ rows: [edited({ [name]: DINNER[name] }, {}, [name])] })
				.ok,
	);
	// A typed rate, a spread and the version are no columns a choice can say.
	expect(Object.keys(fields).filter((name) => !said.includes(name))).toEqual([
		"customRate",
		"amortizeOver",
		"expectedUpdatedAt",
	]);
});

describe("what is sent", () => {
	it("creates it with its own id and every field it had", () => {
		expect(createOf(plain(added()), HERE)).toEqual({
			id: "e1",
			title: "Dinner",
			amount: "100",
			currency: "USD",
			date: "2026-12-02",
			categoryId: "c1",
			rateType: "blue",
			location: "Palermo",
			description: "With Ana",
			excludeFromAnalytics: true,
		});
	});

	it("reads its day in the zone of the account", () => {
		const body = createOf(plain(added()), {
			...HERE,
			zone: "Pacific/Honolulu",
		});
		expect(body.date).toBe("2026-12-01");
	});

	it("updates it with every field the server has now, and only what the choice changed in its place", () => {
		const server = now({
			title: "Dinner with Ana",
			amount: { minor: 12_000, currency: "USD" },
			rateType: "official",
			date: "2026-12-05",
			categoryId: "c2",
			location: "Boedo",
			description: "And Bruno",
			excludeFromAnalytics: false,
			updatedAt: "2026-12-06T00:00:00.000Z",
		});
		const as = (to: Row) => updateOf(plain(edited(to)), server, "120", HERE);
		const all = {
			id: "e1",
			title: "Dinner with Ana",
			amount: "120",
			currency: "USD",
			date: "2026-12-05",
			categoryId: "c2",
			rateType: "official",
			location: "Boedo",
			description: "And Bruno",
			excludeFromAnalytics: false,
			expectedUpdatedAt: "2026-12-06T00:00:00.000Z",
		};
		expect(as({ title: "Supper" })).toEqual({ ...all, title: "Supper" });
		expect(as({ amount: "150" })).toEqual({ ...all, amount: "150" });
		expect(as({ date: "2026-12-03T03:00:00.000Z" })).toEqual({
			...all,
			date: "2026-12-03",
		});
		expect(as({ rateType: "mep" })).toEqual({ ...all, rateType: "mep" });
		expect(as({ categoryId: "c3" })).toEqual({ ...all, categoryId: "c3" });
		const { location: _, ...cleared } = all;
		expect(as({ location: null })).toEqual(cleared);
	});
});

describe("whether the server has it already", () => {
	const lost = plain(added());
	it("a row that says all of it, whatever its rate is called", () => {
		expect(isKeptIn(lost, now(), ZONE)).toBe(true);
		expect(isKeptIn(lost, now({ rateType: "official" }), ZONE)).toBe(true);
	});
	it.each<[string, Partial<ExpenseNow>]>([
		["title", { title: "Dinner for two" }],
		["amount", { amount: { minor: 10_001, currency: "USD" } }],
		["currency", { amount: { minor: 10_000, currency: "EUR" } }],
		["day", { date: "2026-12-01" }],
		["category", { categoryId: null }],
		["place", { location: null }],
		["note", { description: "With Bruno" }],
		["place in the figures", { excludeFromAnalytics: false }],
		["kind", { kind: "income" }],
	])("not one with another %s", (_, over) => {
		expect(isKeptIn(lost, now(over), ZONE)).toBe(false);
	});
	it("150 pesos are not the 150 dollars that were lost", () => {
		const edit = plain(edited({ amount: "150" }));
		const amount = { minor: 15_000, currency: "USD" };
		expect(isKeptIn(edit, now({ amount }), ZONE)).toBe(true);
		const pesos = { ...amount, currency: "ARS" };
		expect(isKeptIn(edit, now({ amount: pesos }), ZONE)).toBe(false);
	});
	it("a change made over this phone's row fits only one that is just that, its rate too", () => {
		expect(isExactly(lost, now(), ZONE)).toBe(true);
		expect(isExactly(lost, now({ rateType: "official" }), ZONE)).toBe(false);
	});
	it("of an edit, only what it changed", () => {
		const edit = plain(edited({ title: "Supper" }));
		expect(isKeptIn(edit, now(), ZONE)).toBe(false);
		const there = now({ title: "Supper", location: "Boedo" });
		expect(isKeptIn(edit, there, ZONE)).toBe(true);
		expect(isExactly(edit, there, ZONE)).toBe(false);
	});
});

it("an update can't say a spread expense, a typed rate or money in", () => {
	expect(isPlainNow(now())).toBe(true);
	expect(isPlainNow(now({ amortizeOver: 3 }))).toBe(false);
	expect(isPlainNow(now({ rateType: "custom" }))).toBe(false);
	expect(isPlainNow(now({ kind: "refund" }))).toBe(false);
});

describe("an amount and its currency stay together", () => {
	const usd = (minor: number) => ({ amount: { minor, currency: "USD" } });
	const ars = { amount: { minor: 10_000, currency: "ARS" } };
	it.each<[string, Row, Partial<ExpenseNow>, boolean]>([
		["150 dollars over 120 dollars", { amount: "150" }, usd(12_000), false],
		["150 dollars over pesos", { amount: "150" }, ars, true],
		[
			"euros over the dollars there were",
			{ currency: "EUR" },
			usd(10_000),
			false,
		],
		["euros over other dollars", { currency: "EUR" }, usd(12_000), true],
		[
			"150 euros over other dollars",
			{ currency: "EUR", amount: "150" },
			usd(12_000),
			false,
		],
		["a rate for dollars over pesos", { rateType: "mep" }, ars, true],
		["a title over pesos", { title: "Supper" }, ars, false],
	])("%s", (_, to, over, apart) => {
		expect(comesApart(plain(edited(to)), now(over))).toBe(apart);
	});
});

describe("the amount of a row that is not changed, to its last digit", () => {
	const edit = plain(edited({ title: "Supper" }, { amount: "10.125" }));
	const server = (over: Partial<ExpenseNow>) =>
		now({ amount: { minor: 1012, currency: "USD" }, ...over });
	it("is the one this phone was given while the row is the same version", () => {
		expect(amountsOf(edit, server({}))).toEqual({ sure: "10.125" });
	});
	it("is asked about once it is another version", () => {
		const updatedAt = "2026-12-06T00:00:00.000Z";
		expect(amountsOf(edit, server({ updatedAt }))).toEqual({
			maybe: ["10.125", "10.12"],
		});
		const amount = { minor: 2000, currency: "USD" };
		expect(amountsOf(edit, server({ updatedAt, amount }))).toEqual({
			maybe: ["20"],
		});
	});
});
