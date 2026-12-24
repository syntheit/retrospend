// The calls a turn-on compares: every personal GET route, with inputs taken
// from the person's own rows, so the phone's answers over the sealed copy can
// be held against the server's. reads.test.ts fails on a personal route that
// is neither here nor excused.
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

export function personalReads(
	records: readonly WireRecord[],
	now: number,
	timeZone: string,
): Read[] {
	const of = (table: string) =>
		records.filter((r) => r.table === table).map((r) => r.row);
	const text = (value: unknown) => String(value);
	/** The newest rows, and those with a value no newer one has: a foreign currency, a card, income. */
	const some = (table: string, by: string, kind: string) => {
		const rows = of(table).sort((a, b) =>
			text(a[by]) < text(b[by]) ? 1 : text(a[by]) > text(b[by]) ? -1 : 0,
		);
		const first = new Map(rows.map((r) => [text(r[kind]), r]).reverse() as []);
		return [...new Set([...rows.slice(0, SOME), ...first.values()])] as Record<
			string,
			unknown
		>[];
	};
	const today = dayKey(new Date(now), timeZone);
	const [year = 0, month = 0] = today.split("-").map(Number);
	const back = (n: number) => {
		const at = year * 12 + (month - 1) - n;
		return Math.floor(at / 12) * 100 + (at % 12) + 1;
	};
	const [book] = of("BudgetBook");
	// A budget has no month before the one it began in.
	const months = Array.from({ length: MONTHS_BACK + 1 }, (_, n) =>
		back(n),
	).filter((m) => !book || m >= Number(book.startMonth));
	const first = back(MONTHS_BACK);
	const from = `${Math.floor(first / 100)}-${String(first % 100).padStart(2, "0")}-01`;

	const expenses = some("Expense", "date", "currency");
	const accounts = some("AssetAccount", "updatedAt", "type");
	const envelopes = some("Envelope", "updatedAt", "kind");
	const title = text(expenses[0]?.title ?? "a").slice(0, 3);
	const each = (
		route: string,
		inputs: readonly unknown[] | readonly Record<string, unknown>[],
	): Read[] => inputs.map((input) => ({ route, input }));
	const byId = (route: string, rows: Record<string, unknown>[]) =>
		each(
			route,
			rows.map((r) => ({ id: r.id })),
		);

	const reads: Read[] = [
		...[
			"accounts.defaults",
			"accounts.export",
			"accounts.list",
			"accounts.order",
			"accounts.summary",
			"budget.bankCheck",
			"budget.hiddenRows",
			"budget.migration",
			"budget.owed",
			"budget.pacing",
			"budget.payoffPlan",
			"budget.rules",
			"budget.welcomeBackState",
			"currencies.rateTable",
			"entry.catalog",
			"entry.defaultRateTypes",
			"figures.firstDay",
			"figures.glance",
			"needs-you.list",
			"recurring.summary",
			"settings.get",
		].map((route) => ({ route })),
		...[
			"accounts.netWorth",
			"accounts.runway",
			"budget.fillFromTargets",
			"budget.history",
			"budget.payoffProjection",
			"budget.planCost",
			"budget.unroutedShares",
			"budget.year",
			"categories.list",
			"figures.insightsYtd",
			"recurring.list",
			"settings.listCategoryPreferences",
			"settings.listFavoriteRates",
		].map((route) => ({ route, input: {} })),
		...["budget.month", "budget.verdict", "budget.leftToSpend"].flatMap(
			(route) =>
				each(
					route,
					months.map((m) => ({ month: m })),
				),
		),
		...each(
			"budget.monthSummary",
			months.slice(1).map((m) => ({ month: m })),
		),
		{ route: "budget.afford", input: { amount: "100" } },
		...each(
			"budget.coverSources",
			envelopes.map((e) => ({ envelopeId: e.id })),
		),
		...each("budget.drafts", [{ kind: "PLAN" }, { kind: "WHAT_IF" }]),
		...each(
			"budget.draftOutcome",
			some("BudgetDraft", "updatedAt", "kind").map((d) => ({ draftId: d.id })),
		),
		...each(
			"budget.interestEstimate",
			accounts
				.filter((a) => text(a.type).startsWith("LIABILITY"))
				.map((a) => ({ liabilityId: a.id })),
		),
		...each("budget.planFill", [
			{ source: "TARGETS" },
			{ source: "SAME_AS_THIS_MONTH" },
			{ source: "THIS_MONTH_SPENT" },
		]),
		{ route: "budget.setupPreset", input: { style: "FLEX" } },
		...byId("accounts.get", accounts),
		...byId("categories.get", some("Category", "id", "kind")),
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
		...each(
			"expenses.duplicates",
			expenses.slice(0, 1).map((e) => ({
				title: e.title,
				amount: e.amount,
				currency: e.currency,
				date: dayKey(new Date(text(e.date)), timeZone),
			})),
		),
		{ route: "expenses.titleSuggestions", input: { q: title } },
		{ route: "search.search", input: { q: title } },
		...each(
			"currencies.convert",
			[...new Set(expenses.map((e) => e.currency))].flatMap((currency) =>
				["toHome", "fromHome"].map((direction) => ({
					currency,
					amount: 12_345,
					direction,
				})),
			),
		),
		...each(
			"currencies.currencySpending",
			[...new Set(expenses.map((e) => e.currency))].map((currency) => ({
				currency,
			})),
		),
		...each(
			"entry.rateOptions",
			expenses.slice(0, 1).map((e) => ({ currency: e.currency, date: today })),
		),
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
			"settings.getPage",
			["budget", "analytics", "wealth", "table", "expense"].map((page) => ({
				page,
			})),
		),
	];
	const hasBudget = book !== undefined;
	return reads.map((read) => {
		const refused = refusalOf(read.route, hasBudget);
		return refused ? { ...read, refused } : read;
	});
}
