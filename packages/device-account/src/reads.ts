// The calls a turn-on compares: every personal GET route, with inputs taken
// from the person's own rows, so the phone's answers over the sealed copy can
// be held against the server's. reads.test.ts fails on a personal route that
// is neither here nor excused.
import {
	duplicateQuerySchema,
	titleSuggestionsQuerySchema,
} from "@retrospend/api-contract";
import { BUDGET_REASON_OF } from "@retrospend/api-contract/errors";
import type { WireRecord } from "@retrospend/api-contract/protection-rows";
import { dayKey } from "@retrospend/domain/time-zone";

export interface Read {
	route: string;
	input?: unknown;
	/** Fields of the answer that are no figure, with the reason beside the read. */
	leaveOut?: readonly string[];
	/** The code both sides may refuse it with, for this person. */
	refused?: string;
}

/** Personal GET routes that are not compared, and why. */
export const NOT_COMPARED: Readonly<Record<string, string>> = {
	"currencies.rateSeries":
		"A chart of public rates, whose history the phone does not hold",
};

/** Routes that read a budget and refuse a person who has none. */
const NEEDS_BUDGET: ReadonlySet<string> = new Set([
	"budget.bankCheck",
	"budget.drafts",
	"budget.fillFromTargets",
	"budget.history",
	"budget.interestEstimate",
	"budget.payoffPlan",
	"budget.payoffProjection",
	"budget.planCost",
	"budget.planFill",
	"budget.rules",
	"budget.year",
]);
/** The one that helps to start a budget and refuses a person who has one. */
const NEEDS_NO_BUDGET = "budget.setupPreset";

/**
 * The refusal that is the right answer for this person, if any. Every other
 * one fails the check even when both sides give it: two failures are not two
 * equal figures.
 */
function refusalOf(route: string, hasBudget: boolean): string | undefined {
	if (hasBudget)
		return route === NEEDS_NO_BUDGET ? BUDGET_REASON_OF.BOOK_EXISTS : undefined;
	return NEEDS_BUDGET.has(route) ? BUDGET_REASON_OF.NO_BOOK : undefined;
}

/**
 * Whether Activity has a line for an expense, by the marks its query goes by
 * (src/server/services/expense-list/query-parts.ts). A row this gets wrong
 * keeps protection off; it never lets a failure pass for a figure.
 */
const hasLine = (e: Record<string, unknown>): boolean =>
	e.status === "FINALIZED" &&
	!e.isAmortizedChild &&
	(e.entryKind === "STANDARD" || e.entryKind === "NOT_SPENDING");

const MONTHS_BACK = 3;
const SOME = 3;

type Row = Record<string, unknown>;
const text = (value: unknown) => String(value);

const dayOfMonth = (month: number, day: number) =>
	[Math.floor(month / 100), month % 100, day]
		.map((n, i) => String(n).padStart(i === 0 ? 4 : 2, "0"))
		.join("-");
const firstOf = (month: number) => dayOfMonth(month, 1);
const lastOf = (month: number) =>
	dayOfMonth(
		month,
		// Of the year 2000 and later, whose leap years are the same: Date.UTC
		// takes a year below 100 for one of the 1900s.
		new Date(
			Date.UTC(2000 + (Math.floor(month / 100) % 400), month % 100, 0),
		).getUTCDate(),
	);

/**
 * What the inputs are taken from. Lists and lookups are asked for some rows,
 * what adds up for all: every account, and every month with rows or a budget.
 */
function sampleOf(
	records: readonly WireRecord[],
	now: number,
	timeZone: string,
) {
	const of = (table: string) =>
		records.filter((r) => r.table === table).map((r) => r.row as Row);
	const newestFirst = (table: string, by: string): Row[] =>
		of(table).sort((a, b) =>
			text(a[by]) < text(b[by]) ? 1 : text(a[by]) > text(b[by]) ? -1 : 0,
		);
	/** The newest rows, and those with a value no newer one has: a foreign currency, a card, income. */
	const some = (table: string, by: string, kind: string): Row[] => {
		const rows = newestFirst(table, by);
		const first = new Map<string, Row>(
			rows.map((r): [string, Row] => [text(r[kind]), r]).reverse(),
		);
		return [...new Set<Row>([...rows.slice(0, SOME), ...first.values()])];
	};
	const dayOf = (at: Date) => dayKey(at, timeZone);
	const today = dayOf(new Date(now));
	const [year = 0, month = 0] = today.split("-").map(Number);
	const back = (n: number) => {
		const at = year * 12 + (month - 1) - n;
		return Math.floor(at / 12) * 100 + (at % 12) + 1;
	};
	const first = back(MONTHS_BACK);
	const [book] = of("BudgetBook");
	/** Every month before this one, back to `month`. */
	const since = (month: number): number[] => {
		const found: number[] = [];
		for (let n = 1; back(n) >= month; n++) found.push(back(n));
		return found;
	};
	// Never the ones in between: a mistyped year would make thousands of them.
	const monthsWithRows = new Set(
		of("Expense").map((e) =>
			Number(
				dayOf(new Date(text(e.date)))
					.slice(0, 7)
					.replace("-", ""),
			),
		),
	);
	return {
		some,
		dayOf,
		today,
		from: firstOf(first),
		hasBudget: book !== undefined,
		// A budget has no month before the one it began in.
		months: Array.from({ length: MONTHS_BACK + 1 }, (_, n) => back(n)).filter(
			(m) => !book || m >= Number(book.startMonth),
		),
		budgetMonths: book ? since(Number(book.startMonth)) : [back(1)],
		monthsWithRows: [...monthsWithRows],
		expenses: some("Expense", "date", "currency"),
		allExpenses: newestFirst("Expense", "date"),
		accounts: of("AssetAccount"),
	};
}
type Sample = ReturnType<typeof sampleOf>;

const plain = (...routes: string[]): Read[] =>
	routes.map((route) => ({ route }));
const withNoFilter = (...routes: string[]): Read[] =>
	routes.map((route) => ({ route, input: {} }));
const each = (route: string, inputs: readonly unknown[]): Read[] =>
	inputs.map((input) => ({ route, input }));
const byId = (route: string, rows: readonly Row[]): Read[] =>
	each(
		route,
		rows.map((r) => ({ id: r.id })),
	);

const budgetReads = ({ some, months, budgetMonths }: Sample): Read[] => [
	...plain(
		"budget.bankCheck",
		"budget.hiddenRows",
		"budget.migration",
		"budget.owed",
		"budget.pacing",
		"budget.payoffPlan",
		"budget.rules",
		"budget.welcomeBackState",
	),
	...withNoFilter(
		"budget.fillFromTargets",
		"budget.history",
		"budget.payoffProjection",
		"budget.planCost",
		"budget.unroutedShares",
		"budget.year",
	),
	...["budget.month", "budget.verdict", "budget.leftToSpend"].flatMap((route) =>
		each(
			route,
			months.map((m) => ({ month: m })),
		),
	),
	...each(
		"budget.monthSummary",
		budgetMonths.map((month) => ({ month })),
	),
	{ route: "budget.afford", input: { amount: "100" } },
	...each(
		"budget.coverSources",
		some("Envelope", "updatedAt", "kind").map((e) => ({ envelopeId: e.id })),
	),
	...each("budget.drafts", [{ kind: "PLAN" }, { kind: "WHAT_IF" }]),
	...each(
		"budget.draftOutcome",
		some("BudgetDraft", "updatedAt", "kind").map((d) => ({ draftId: d.id })),
	),
	...each("budget.planFill", [
		{ source: "TARGETS" },
		{ source: "SAME_AS_THIS_MONTH" },
		{ source: "THIS_MONTH_SPENT" },
	]),
	{ route: "budget.setupPreset", input: { style: "FLEX" } },
];

const accountReads = ({ some, accounts }: Sample): Read[] => [
	...plain(
		"accounts.defaults",
		"accounts.export",
		"accounts.list",
		"accounts.order",
		"accounts.summary",
		"settings.get",
	),
	...withNoFilter(
		"accounts.netWorth",
		"accounts.runway",
		"categories.list",
		"settings.listCategoryPreferences",
		"settings.listFavoriteRates",
	),
	...byId("accounts.get", accounts),
	...byId("categories.get", some("Category", "id", "kind")),
	...each(
		"budget.interestEstimate",
		accounts
			// A closed one is refused, and has no interest any more.
			.filter((a) => text(a.type).startsWith("LIABILITY") && !a.closedAt)
			.map((a) => ({ liabilityId: a.id })),
	),
	...each(
		"settings.getPage",
		["budget", "analytics", "wealth", "table", "expense"].map((page) => ({
			page,
		})),
	),
];

/**
 * What the newest row that can be asked about gives, by the route's own rule.
 * The app keeps titles no route takes: a budget's own rows have none, a part
 * of an installment or an imported one may be too long, and an old one may
 * hold a control character.
 */
function newestAskable<Q>(
	rows: readonly Row[],
	questionOf: (row: Row) => Q,
	route: { safeParse(question: Q): { success: boolean } },
): Q | undefined {
	for (const row of rows) {
		const question = questionOf(row);
		if (route.safeParse(question).success) return question;
	}
	return undefined;
}

function expenseReads(sample: Sample): Read[] {
	const { some, expenses, allExpenses, today, dayOf } = sample;
	const duplicate = newestAskable(
		allExpenses,
		(e) => ({
			title: e.title,
			amount: e.amount,
			currency: e.currency,
			date: dayOf(new Date(text(e.date))),
		}),
		duplicateQuerySchema,
	);
	const search = newestAskable(
		allExpenses,
		// Whole characters: half of an emoji is another text to each side.
		(e) => ({ q: [...text(e.title).trim()].slice(0, 3).join("") }),
		titleSuggestionsQuerySchema,
	) ?? { q: "a" };
	const currencies = [...new Set(expenses.map((e) => e.currency))];
	return [
		...plain(
			"currencies.rateTable",
			"entry.catalog",
			"entry.defaultRateTypes",
			"needs-you.list",
			"recurring.summary",
		),
		...withNoFilter("recurring.list"),
		...byId("recurring.get", some("RecurringTemplate", "id", "direction")),
		...byId("expenses.get", expenses),
		...expenses.map((e) => ({
			route: "expenses.row",
			input: { id: e.id },
			...(!hasLine(e) && { refused: "not_found" }),
		})),
		...each("expenses.list", [
			{ limit: 200 },
			{ limit: 200, filter: "range=all" },
		]),
		...each("expenses.duplicates", duplicate ? [duplicate] : []),
		{ route: "expenses.titleSuggestions", input: search },
		{ route: "search.search", input: search },
		...each(
			"currencies.convert",
			currencies.flatMap((currency) =>
				["toHome", "fromHome"].map((direction) => ({
					currency,
					amount: 12_345,
					direction,
				})),
			),
		),
		...each(
			"currencies.currencySpending",
			currencies.map((currency) => ({ currency })),
		),
		...each(
			"entry.rateOptions",
			expenses.slice(0, 1).map((e) => ({ currency: e.currency, date: today })),
		),
	];
}

const figureReads = ({ from, today, monthsWithRows }: Sample): Read[] => [
	...plain("figures.firstDay", "figures.glance"),
	...withNoFilter("figures.insightsYtd"),
	{
		route: "figures.read",
		input: { ids: "spent,owed.owedToYou,owed.youOwe,netWorth" },
		// Where the server's change log stood, for the copy the old engine keeps.
		leaveOut: ["basis"],
	},
	{ route: "figures.insightsMonths", input: { to: today } },
	{ route: "figures.insightsCashflow", input: { from, to: today } },
	{
		route: "figures.insightsSummary",
		input: { from, to: today, compare: "true" },
	},
	...each(
		"figures.insightsSummary",
		monthsWithRows.map((m) => ({ from: firstOf(m), to: lastOf(m) })),
	),
];

export function personalReads(
	records: readonly WireRecord[],
	now: number,
	timeZone: string,
): Read[] {
	const sample = sampleOf(records, now, timeZone);
	return [
		...accountReads(sample),
		...budgetReads(sample),
		...expenseReads(sample),
		...figureReads(sample),
	].map((read) => {
		const refused = refusalOf(read.route, sample.hasBudget);
		return refused ? { ...read, refused } : read;
	});
}
