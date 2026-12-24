/** Drafts, next month's plan, debts, the rows a migration left, and a budget's start. */
import { addMonths } from "@retrospend/domain/envelope/calendar";
import type { Hooks } from "./index";
import type { World } from "./world";

export async function plans(w: World): Promise<void> {
	const { call, both, undo, id, open, envelopeIds: e } = w;
	const plan = {
		id: id(70),
		kind: "PLAN",
		month: addMonths(w.month, 1),
		lines: [{ envelopeId: e[1], amount: "77" }],
	};
	await call("budget.saveDraft", plan);
	await call("budget.drafts", { kind: "PLAN" });
	await call("budget.draftOutcome", { draftId: plan.id });
	await both("budget.applyDraft", { draftId: plan.id });
	await both("budget.unapplyDraft", { draftId: plan.id });
	await both("budget.applyDraft", { draftId: plan.id });
	await undo(
		"budget",
		await both("budget.fundPlanNow", { draftId: plan.id, batchId: id(71) }),
	);
	await undo(
		"budget",
		await both("budget.usePlan", {
			batchId: id(72),
			amount: "20",
			rest: "LEAVE",
		}),
	);
	const whatIf = {
		id: id(73),
		kind: "WHAT_IF",
		month: plan.month,
		moves: [{ id: id(74), from: e[9], to: e[8], amount: "3" }],
	};
	await call("budget.saveDraft", whatIf);
	await call("budget.draftOutcome", { draftId: whatIf.id });
	await both("budget.applyDraft", { draftId: whatIf.id, batchId: id(75) });
	await call("budget.saveDraft", { ...whatIf, id: id(76) });
	await call("budget.discardDraft", { draftId: id(76) });

	const payoff = {
		strategy: "AVALANCHE",
		extraMonthly: "25",
		envelopeId: e[14],
	};
	await undo("budget", await both("budget.savePayoffPlan", payoff));
	await both("budget.savePayoffPlan", { ...payoff, extraMonthly: "30" });
	await call("budget.payoffPlan");
	await both("budget.revertPayoffPlan", {});
	const loan = { id: id(78), name: "Loan", type: "LIABILITY_LOAN" };
	await call("accounts.create", { ...loan, currency: w.home, balance: "900" });
	const inHome = { id: loan.id, currency: w.home };
	// A debt in another currency is refused.
	for (const [i, debt] of [
		inHome,
		...open.filter((x) => x.type.startsWith("LIABILITY")),
	].entries())
		await both("budget.recordDebtPayment", {
			id: id(85 + i),
			liabilityId: debt.id,
			fromAccountId: null,
			envelopeId: e[15],
			principal: "1",
			interest: "0.25",
			date: "2026-10-11",
		});
	await call("budget.interestEstimate", { liabilityId: loan.id });

	const hidden = await call("budget.hiddenRows");
	const rows = hidden.rows as { id: string }[];
	const answers = rows.map((r) => ({ id: r.id, answer: "NOT_SPENDING" }));
	const { result: answered } = await both("budget.resolveHidden", { answers });
	await both("budget.revertHidden", answered);
	await call("budget.dismissMigrationNotice", {});
	await call("budget.month", {});
	await call("needs-you.list");
}

/** Income rules: made, changed, ordered, run by an income and by hand. */
export async function rules(w: World): Promise<void> {
	const { call, both, undo, id, home, envelopeIds: e } = w;
	const rule = (n: number, basisPoints: number) => ({
		id: id(n),
		name: `Rule ${n}`,
		match: { kind: "ANY" },
		action: { kind: "PERCENT", basisPoints },
		envelopeId: e[n % 20],
	});
	await call("budget.createRule", rule(80, 1000));
	await call("budget.createRule", rule(81, 500));
	await call("budget.createRule", {
		...rule(82, 700),
		match: { kind: "TITLE", contains: "side" },
	});
	await call("budget.updateRule", { id: id(81), active: false });
	const { length } = await call("budget.rules");
	if (length < 3) throw new Error("The rules are not there");
	const all = await call("budget.rules");
	await call("budget.reorderRules", {
		ids: all.map((r: { id: string }) => r.id).reverse(),
	});
	await call("income.create", {
		id: id(83),
		title: "Side job",
		amount: "1000",
		currency: home,
		date: "2026-10-14",
	});
	await call("budget.month", {});
	await undo(
		"budget",
		await both("budget.applyRule", { batchId: id(84), ruleId: id(80) }),
	);
	await call("budget.archiveRule", { id: id(82) });
	await call("budget.rules");
	await call("budget.month", {});
}

/** Starts over, then leaves the book and sets one up from nothing. */
export async function setup(
	w: World,
	{ dropBook, keepRows }: Hooks,
): Promise<void> {
	const { call, both, undo, id } = w;
	await both("budget.reset", { batchId: id(90) });
	await call("budget.month", {});
	await keepRows("before the budget goes");
	await dropBook();
	await call("budget.month", {});
	await call("budget.setupPreset", { style: "FLEX" });
	const start = {
		style: "LIMITS",
		groups: [{ key: "g", name: "Spending", role: "SPENDING" }],
		envelopes: [
			{
				key: "a",
				name: "Food",
				groupKey: "g",
				kind: "MONTHLY",
				isDefault: true,
				categoryIds: [w.categoryIds[0]],
				target: { kind: "MONTHLY", amount: "500" },
			},
		],
	};
	const made = await both("budget.setup", start);
	await call("budget.month", {});
	await undo("budget", made);
	await call("budget.setup", { ...start, style: "FLEX" });
	await undo(
		"budget",
		await both("budget.confirmStartingMoney", { id: id(91), amount: "1500" }),
	);
	await call("budget.month", {});
	await call("figures.glance");
}
