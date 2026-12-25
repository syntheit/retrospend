import { contract } from "@retrospend/api-contract";
import { listContractRoutes } from "@retrospend/api-contract/common";
import { placeOf } from "@retrospend/api-contract/protection-places";
import type { WireRecord } from "@retrospend/api-contract/protection-rows";
import { expect, it } from "vitest";
import { NOT_COMPARED, personalReads } from "./reads";

const NOW = Date.parse("2026-01-15T02:00:00.000Z");
const row = (table: string, columns: object) =>
	({
		table,
		row: { id: `${table}-1`, updatedAt: "2026", ...columns },
	}) as never;
/** An expense Activity has a line for. */
const LISTED = {
	status: "FINALIZED",
	entryKind: "STANDARD",
	isAmortizedChild: false,
};
const rows: WireRecord[] = [
	row("Expense", {
		...LISTED,
		title: "Lunch",
		date: "2026-01-02",
		currency: "ARS",
	}),
	row("AssetAccount", { type: "LIABILITY_LOAN" }),
	row("Envelope", { kind: "MONTHLY" }),
	row("BudgetDraft", { kind: "PLAN" }),
	row("Category", { kind: "EXPENSE" }),
	row("RecurringTemplate", { direction: "OUT" }),
];

it("asks every personal GET route of the contract, or says why not", () => {
	const personal = listContractRoutes(contract)
		.filter((r) => r.method === "GET" && placeOf(r) === "phone")
		.map((r) => r.key.join("."));
	const asked = personalReads(rows, NOW, "UTC").map((r) => r.route);
	expect(personal.length).toBeGreaterThan(50);
	expect([...new Set([...asked, ...Object.keys(NOT_COMPARED)])].sort()).toEqual(
		personal.sort(),
	);
	for (const route of Object.keys(NOT_COMPARED))
		expect(asked).not.toContain(route);
});

it("takes the newest rows and one of each kind, and the months across a new year in the person's zone", () => {
	const many = Array.from({ length: 9 }, (_, i) =>
		row("Expense", {
			id: `e${i}`,
			title: "x",
			date: `2026-01-0${i + 1}`,
			currency: i === 0 ? "USD" : "ARS",
		}),
	);
	const reads = personalReads(many, NOW, "UTC");
	const of = (route: string) =>
		reads.filter((r) => r.route === route).map((r) => r.input);
	expect(of("expenses.get")).toEqual([
		{ id: "e8" },
		{ id: "e7" },
		{ id: "e6" },
		{ id: "e0" },
	]);
	expect(of("budget.month")).toEqual([
		{ month: 202601 },
		{ month: 202512 },
		{ month: 202511 },
		{ month: 202510 },
	]);
	expect(of("figures.insightsCashflow")).toEqual([
		{ from: "2025-10-01", to: "2026-01-15" },
	]);
	expect(
		personalReads(many, NOW, "America/Argentina/Buenos_Aires").find(
			(r) => r.route === "figures.insightsMonths",
		)?.input,
	).toEqual({ to: "2026-01-14" });
});

it("expects a refusal only where this person's own budget, or having none, explains it", () => {
	const refused = (given: WireRecord[]) =>
		new Map(
			personalReads(given, NOW, "UTC").flatMap((r) =>
				r.refused ? [[r.route, r.refused]] : [],
			),
		);
	expect(refused([...rows, row("BudgetBook", { startMonth: 202501 })])).toEqual(
		new Map([["budget.setupPreset", "budget_book_exists"]]),
	);
	const none = refused(rows);
	expect(none.has("budget.setupPreset")).toBe(false);
	expect(none.get("budget.history")).toBe("budget_no_book");
	// Someone who owes money and never made a budget.
	expect(none.get("budget.interestEstimate")).toBe("budget_no_book");
	expect(none.has("accounts.netWorth")).toBe(false);
});

it("asks for every account, for every month with rows and for every month of the budget", () => {
	const reads = personalReads(
		[
			...Array.from({ length: 9 }, (_, i) =>
				row("AssetAccount", { id: `a${i}`, type: "ASSET_BANK" }),
			),
			row("Expense", {
				...LISTED,
				title: "x",
				// Already November in UTC, still October for the person.
				date: "2024-11-01T01:00:00.000Z",
				currency: "ARS",
			}),
			row("BudgetBook", { startMonth: 202506 }),
		],
		NOW,
		"America/Argentina/Buenos_Aires",
	);
	const of = (route: string) =>
		reads.filter((r) => r.route === route).map((r) => r.input);
	expect(of("accounts.get")).toHaveLength(9);
	expect(of("budget.monthSummary")).toEqual(
		[202512, 202511, 202510, 202509, 202508, 202507, 202506].map((month) => ({
			month,
		})),
	);
	// The last quarter as before, and the one month with a row by itself.
	expect(of("figures.insightsSummary")).toEqual([
		{ from: "2025-10-01", to: "2026-01-14", compare: "true" },
		{ from: "2024-10-01", to: "2024-10-31" },
	]);
});

it("a mistyped year costs one question, not one for every month since", () => {
	const at = (date: string) =>
		row("Expense", { ...LISTED, id: date, title: "x", date, currency: "ARS" });
	const reads = personalReads(
		[
			at("0026-12-01T12:00:00.000Z"),
			at("2023-02-10T12:00:00.000Z"),
			at("2023-02-20T12:00:00.000Z"),
			at("2202-02-10T12:00:00.000Z"),
		],
		NOW,
		"UTC",
	);
	expect(reads.length).toBeLessThan(150);
	const months = reads
		.filter((r) => r.route === "figures.insightsSummary")
		.map((r) => r.input);
	expect(months.slice(1)).toEqual(
		expect.arrayContaining([
			{ from: "0026-12-01", to: "0026-12-31" },
			{ from: "2023-02-01", to: "2023-02-28" },
			{ from: "2202-02-01", to: "2202-02-28" },
		]),
	);
	expect(months).toHaveLength(4);
});

it("asks a budget only about the months since it began", () => {
	const reads = personalReads(
		[...rows, row("BudgetBook", { startMonth: 202512 })],
		NOW,
		"UTC",
	);
	for (const route of ["budget.month", "budget.verdict", "budget.leftToSpend"])
		expect(reads.filter((r) => r.route === route).map((r) => r.input)).toEqual([
			{ month: 202601 },
			{ month: 202512 },
		]);
	expect(
		reads.filter((r) => r.route === "budget.monthSummary").map((r) => r.input),
	).toEqual([{ month: 202512 }]);
});

it.each([
	["an ordinary one", {}, undefined],
	["a transfer", { entryKind: "NOT_SPENDING" }, undefined],
	["a budget's starting money", { entryKind: "STARTING_BALANCE" }, "not_found"],
	["an adjustment", { entryKind: "ADJUSTMENT" }, "not_found"],
	["one part of an installment", { isAmortizedChild: true }, "not_found"],
	["a draft", { status: "DRAFT" }, "not_found"],
])("Activity's line for %s", (_what, marks, refused) => {
	const expense = { title: "x", date: "2026-01-02", currency: "ARS" };
	const reads = personalReads(
		[row("Expense", { ...LISTED, ...expense, ...marks })],
		NOW,
		"UTC",
	);
	expect(reads.find((r) => r.route === "expenses.row")?.refused).toBe(refused);
	expect(reads.find((r) => r.route === "expenses.get")).not.toHaveProperty(
		"refused",
	);
});

it.each([
	["Hi\u{1F355} pizza", "Hi\u{1F355}"],
	["\u{1F355}\u{1F355}\u{1F355}\u{1F355}", "\u{1F355}\u{1F355}\u{1F355}"],
	["   Lunch", "Lun"],
	["  ", "a"],
])(
	"searches for the start of %j without cutting a character or asking for nothing",
	(title, q) => {
		const reads = personalReads(
			[
				row("Expense", {
					...LISTED,
					title,
					date: "2026-01-02",
					currency: "ARS",
				}),
			],
			NOW,
			"UTC",
		);
		for (const route of ["search.search", "expenses.titleSuggestions"])
			expect(reads.find((r) => r.route === route)?.input).toEqual({ q });
	},
);

it("asks for the interest of open debts only: a closed one has none", () => {
	const reads = personalReads(
		[
			row("AssetAccount", {
				id: "open",
				type: "LIABILITY_LOAN",
				closedAt: null,
			}),
			row("AssetAccount", {
				id: "paid",
				type: "LIABILITY_LOAN",
				closedAt: "2026",
			}),
		],
		NOW,
		"UTC",
	);
	const of = (route: string) =>
		reads.filter((r) => r.route === route).map((r) => r.input);
	expect(of("budget.interestEstimate")).toEqual([{ liabilityId: "open" }]);
	expect(of("accounts.get")).toEqual([{ id: "open" }, { id: "paid" }]);
});
