/** Every read, over the ledger as it was seeded. */
import type { World } from "./world";

const INSIGHTS = { from: "2026-09-01", to: "2026-10-15" };

export async function reads(w: World): Promise<void> {
	const { call } = w;
	for (const route of [
		"accounts.summary",
		"accounts.defaults",
		"accounts.order",
		"accounts.export",
		"budget.owed",
		"budget.welcomeBackState",
		"budget.bankCheck",
		"budget.rules",
		"budget.payoffPlan",
		"budget.migration",
		"budget.hiddenRows",
		"budget.pacing",
		"figures.glance",
		"figures.firstDay",
		"entry.catalog",
		"entry.defaultRateTypes",
		"recurring.summary",
		"needs-you.list",
		"settings.get",
		"currencies.rateTable",
	])
		await call(route);
	await call("accounts.netWorth", {});
	await call("accounts.netWorth", { days: 365, changeDays: 30 });
	await call("accounts.runway", {});
	for (const a of w.accounts) await call("accounts.get", { id: a.id });

	await call("budget.month", { month: w.lastMonth });
	for (const route of ["verdict", "leftToSpend", "fillFromTargets"])
		await call(`budget.${route}`, {});
	await call("budget.monthSummary", { month: w.lastMonth });
	await call("budget.year", { year: 2026 });
	const history = await call("budget.history", { limit: 30 });
	await call("budget.history", { limit: 30, cursor: history.nextCursor });
	await call("budget.unroutedShares", {});
	await call("budget.drafts", { kind: "WHAT_IF" });
	await call("budget.coverSources", { envelopeId: w.envelopeIds[2] });
	await call("budget.afford", { amount: "100" });
	await call("budget.planFill", { source: "TARGETS" });
	await call("budget.planFill", { source: "THIS_MONTH_SPENT" });
	await call("budget.planCost", {});
	await call("budget.payoffProjection", {
		strategy: "SNOWBALL",
		extraMonthly: "50",
	});
	for (const a of w.accounts.filter((x) => x.type.startsWith("LIABILITY")))
		await call("budget.interestEstimate", { liabilityId: a.id });

	await call("figures.insightsSummary", { ...INSIGHTS, compare: "true" });
	await call("figures.insightsMonths", { to: INSIGHTS.to });
	await call("figures.insightsYtd", {});
	await call("figures.insightsYtd", { cat: w.categoryIds[0] });
	await call("figures.insightsCashflow", INSIGHTS);
	await call("figures.read", {
		ids: "spent,netWorth,owed.owedToYou,owed.youOwe",
	});
	await call("recurring.list", {});
	await call("categories.get", { id: w.categoryIds[0] });
	await call("entry.rateOptions", {
		currency: w.home === "USD" ? "ARS" : "USD",
		date: "2026-10-10",
		amount: "12.5",
	});
	await lists(w);
	await currencies(w);
}

/** The Activity list: pages, every filter, and a text search. */
async function lists({ call, ...w }: World): Promise<void> {
	const list = (filter: string, cursor?: string) =>
		call("expenses.list", { limit: 30, filter, cursor });
	const first = await list("range=all");
	const second = await list("range=all", first.nextCursor);
	await list("range=all", second.nextCursor);
	await call("expenses.list", {});
	for (const filter of [
		"kind=payment",
		"kind=in,refund",
		"kind=transfer",
		"cat=none",
		`cat=${w.categoryIds[0]},none`,
		`person=user:${w.bobId}`,
		"paidby=me",
		`paidby=user:${w.bobId}`,
		`person=shadow:${w.guestId}`,
		`project=${w.hiddenProjectId}`,
		"q=shared",
		"q=dinner",
		"q=lunch transfer",
		"q=40",
	])
		await list(`range=all&${filter}`);
	const own = first.items.find((i: { id: string }) => !i.id.includes(":")) as {
		id: string;
	};
	for (const { id } of first.items.slice(0, 6))
		await call("expenses.row", { id });
	await call("expenses.get", { id: own.id });
	const seen = await call("expenses.get", { id: own.id });
	await call("expenses.duplicates", {
		title: seen.title,
		amount: "12.34",
		currency: seen.amount.currency,
		date: seen.date,
	});
	await call("expenses.titleSuggestions", { q: "ex" });
	await call("search.search", { q: "bob" });
	await call("search.search", { q: "ana" });
	await call("search.search", { q: "food" });
	const hits = await call("search.search", {
		q: "e",
		types: "expenses",
		limit: 5,
	});
	const cursor = hits.groups?.[0]?.nextCursor;
	if (cursor)
		await call("search.search", {
			q: "e",
			types: "expenses",
			limit: 5,
			cursor,
		});
}

async function currencies({ call, home }: World): Promise<void> {
	const other = home === "ARS" ? "USD" : "ARS";
	await call("currencies.rateSeries", { currency: "ARS", range: "3M" });
	await call("currencies.currencySpending", { currency: "ARS" });
	for (const direction of ["toHome", "fromHome"])
		await call("currencies.convert", {
			currency: other,
			amount: 12345,
			direction,
		});
}
