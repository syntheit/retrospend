/** A closed month written into, then the next one: the clock moves, the open month closes and a new budget period begins. */
import type { Hooks } from "./index";
import type { World } from "./world";

/** In the month after the scenario's own for both ledgers, whose months start on the 1st and the 28th. */
const NOVEMBER = new Date("2026-11-10T15:00:00Z");

export async function nextMonth(
	w: World,
	{ moveClock, keepRows }: Hooks,
): Promise<void> {
	const { call, both, undo, id, home, envelopeIds: e } = w;
	const lunch = {
		title: "Late lunch",
		amount: "13.37",
		currency: "USD",
		categoryId: w.categoryIds[0],
	};
	const last = await call("budget.month", { month: w.lastMonth });
	await call("expenses.create", {
		...lunch,
		id: id(120),
		date: last.month.from,
	});
	await keepRows("after a write into a closed month");
	await call("budget.month", { month: w.lastMonth });
	await call("budget.monthSummary", { month: w.lastMonth });

	await call("accounts.create", {
		id: id(121),
		name: "Dollars",
		type: "CASH",
		currency: "USD",
		balance: "100",
		isLiquid: true,
		inBudget: true,
	});
	await call("budget.bankCheck");
	// The ARS book goes from blue to MEP; the other currency has one type, so its start day moves.
	await both(
		"budget.setPeriod",
		home === "ARS" ? { rateType: "mep" } : { startDay: 5 },
	);
	await figures(w);

	moveClock(NOVEMBER);
	await figures(w);
	await call("budget.monthSummary", { month: w.month });
	// Its own month is closed now, so this revises it.
	const open = await call("budget.month", { month: w.month });
	await call("expenses.create", {
		...lunch,
		id: id(122),
		date: open.month.from,
	});
	await call("expenses.create", { ...lunch, id: id(123), date: "2026-11-09" });
	await call("budget.month", { month: w.month });
	await undo(
		"budget",
		await both("budget.reconcile", { id: id(124), bank: "7000" }),
	);
	await both("budget.reconcile", { id: id(125), bank: "6000" });
	await both("budget.setLimit", {
		id: id(126),
		envelopeId: e[3],
		amount: "40",
		currency: "USD",
		scope: "FROM_NOW_ON",
	});
	await figures(w);
	await elsewhere(w);
}

/** A project counts elsewhere from here on: open months follow, closed ones stay. */
async function elsewhere(w: World): Promise<void> {
	const { call, both, undo, id, envelopeIds: e } = w;
	const route = (routing: string, envelopeId: string | null) =>
		both("budget.setProjectRouting", {
			projectId: w.hiddenProjectId,
			routing,
			envelopeId,
		});
	// Each is undone, which fails here if it was refused.
	for (const change of [
		() => route("ENVELOPE", e[6] as string),
		() => route("CATEGORY", null),
		() => both("budget.archiveEnvelope", { id: id(127), envelopeId: e[6] }),
		() =>
			both("budget.mergeEnvelopes", {
				id: id(128),
				intoId: e[9],
				fromIds: [e[6]],
			}),
	]) {
		const done = await change();
		await figures(w);
		await undo("budget", done);
	}
	await figures(w);
	await call("budget.monthSummary", { month: w.month });
}

/** What a month's turn moves. */
async function figures({ call, month }: World): Promise<void> {
	for (const route of [
		"budget.bankCheck",
		"budget.pacing",
		"budget.owed",
		"budget.welcomeBackState",
		"figures.glance",
		"accounts.summary",
		"needs-you.list",
		"recurring.summary",
	])
		await call(route);
	for (const route of [
		"budget.month",
		"budget.verdict",
		"budget.leftToSpend",
		"accounts.netWorth",
		"accounts.runway",
		"figures.insightsYtd",
	])
		await call(route, {});
	await call("budget.month", { month });
	await call("budget.year", { year: 2026 });
}
