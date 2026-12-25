import {
	RECORD_MODELS,
	type RecordModel,
	recordSpec,
} from "@retrospend/api-contract/protection-inventory";
import {
	toWireRow,
	type WireRecord,
	type WireRow,
} from "@retrospend/api-contract/protection-rows";
import { describe, expect, it } from "vitest";
import { cutLoose, ruleOf } from "./without-lost";

const ctx = {
	userId: "me",
	rateTypeOf: (currency: string) => (currency === "ARS" ? "blue" : "official"),
	defaultName: "Everything else",
};
const row = (table: RecordModel, of: WireRow): WireRecord => ({
	table,
	row: of,
});
const user = row("User", {
	id: "me",
	monthlyIncome: "900",
	monthlyIncomeCurrency: "ARS",
	defaultAccounts: null,
});
const CREATED = "2026-03-04T05:06:07.000Z";
const book = row("BudgetBook", {
	id: "book",
	createdById: "me",
	currency: "ARS",
	startMonth: 202603,
	monthStartDay: 5,
	defaultEnvelopeId: "rest",
	startingBalanceExpenseId: null,
	createdAt: CREATED,
});
const envelope = (id: string, more: WireRow = {}) =>
	row("Envelope", {
		id,
		bookId: "book",
		sortOrder: 3,
		groupId: null,
		targetTemplateId: null,
		targetLiabilityId: null,
		wealthAccountId: null,
		leftoverSweepToId: null,
		leftoverRule: "CARRY",
		...more,
	});
const member = row("BudgetMember", { id: "m", bookId: "book", userId: "me" });
const period = row("BookPeriod", {
	id: "p",
	bookId: "book",
	fromMonth: 202603,
	rateType: "blue",
});
/** A budget that holds together. */
const BUDGET = [user, book, envelope("rest"), member, period];
const without = (rows: readonly WireRecord[], ...lost: WireRecord[]) =>
	rows.filter((r) => !lost.includes(r));
const cutOf = (rows: readonly WireRecord[]) => cutLoose(rows, ctx);
/** What became of the rows of one table. */
const left = (rows: readonly WireRecord[], table: RecordModel) =>
	cutOf(rows)
		.rows.filter((r) => r.table === table)
		.map((r) => r.row);

describe("the rule of every reference", () => {
	it("is decided for each one the sealed rows have, as the plan says", () => {
		const rules = RECORD_MODELS.flatMap((table) =>
			Object.entries(recordSpec(table).refs)
				.filter(([, to]) => to !== "User" && to !== "ExchangeRate")
				.map(([column]): [string, unknown] => [
					`${table}.${column}`,
					ruleOf(table, column),
				]),
		);
		const goes = rules.filter(([, rule]) => rule === "goes").map(([at]) => at);
		expect(goes.sort()).toEqual(
			[
				"AccountLeg.accountId",
				"AccountLeg.expenseId",
				"AccountLeg.transferId",
				"AccountPicture.accountId",
				"AnalyticsCategoryPreference.categoryId",
				"AssetHistory.assetId",
				"AssetRateType.accountId",
				"AssetSnapshot.accountId",
				"BookPeriod.bookId",
				"Budget.categoryId",
				"BudgetDraft.bookId",
				"BudgetMember.bookId",
				"BudgetMovement.bookId",
				"BudgetMovement.revertsId",
				"BudgetRowValue.bookId",
				"Envelope.bookId",
				"EnvelopeCategory.bookId",
				"EnvelopeCategory.categoryId",
				"EnvelopeCategory.envelopeId",
				"EnvelopeChange.bookId",
				"EnvelopeGroup.bookId",
				"IncomeRule.bookId",
				"IncomeRule.envelopeId",
				"IncomeRuleRun.bookId",
				"MonthClose.bookId",
				"PayoffPlan.bookId",
				"Settlement.forgiveEnvelopeId",
				"SharedTransaction.categoryId",
				"SplitParticipant.categoryId",
				"WealthTransfer.bookId",
			].sort(),
		);
		const sets = Object.fromEntries(
			rules.filter(
				([, rule]) => rule !== "goes" && JSON.stringify(rule) !== "{}",
			),
		);
		expect(sets).toEqual({
			"BudgetBook.defaultEnvelopeId": "again",
			"Expense.parentId": { isAmortizedChild: false },
			"Envelope.leftoverSweepToId": { leftoverRule: "CARRY" },
			"ProjectParticipant.budgetEnvelopeId": { budgetRouting: "CATEGORY" },
		});
		expect(rules.length).toBeGreaterThan(50);
	});

	it("a reference nobody decided on throws, and is never cleared by guess", () => {
		expect(() => ruleOf("IncomeRuleRun", "expenseId")).toThrow(
			"No rule for IncomeRuleRun.expenseId",
		);
	});
});

describe("cutting loose", () => {
	it("changes nothing where nothing is missing", () => {
		expect(cutOf(BUDGET)).toEqual({
			rows: BUDGET,
			along: {},
			madeAgain: [],
			losesBudget: false,
		});
	});

	it("goes on until nothing dangles, in whatever order the rows come", () => {
		const undo = row("BudgetMovement", {
			id: "undo",
			bookId: "book",
			fromEnvelopeId: "rest",
			toEnvelopeId: null,
			revertsId: "move",
			sourceExpenseId: null,
		});
		// Both its envelopes are lost, so it goes, and then so does its undo.
		const move = row("BudgetMovement", {
			id: "move",
			bookId: "book",
			fromEnvelopeId: "a",
			toEnvelopeId: "b",
			revertsId: null,
			sourceExpenseId: null,
		});
		for (const moves of [
			[undo, move],
			[move, undo],
		]) {
			const cut = cutOf([...moves, ...BUDGET]);
			expect(cut.rows).toEqual(BUDGET);
			expect(cut.along).toEqual({ BudgetMovement: 2 });
		}
	});

	it("a move keeps the side that is left, which makes it one with Not planned yet", () => {
		const move = {
			id: "move",
			bookId: "book",
			fromEnvelopeId: "lost",
			toEnvelopeId: "rest",
			amount: "20",
			revertsId: null,
			sourceExpenseId: "lost",
		};
		expect(
			left([...BUDGET, row("BudgetMovement", move)], "BudgetMovement"),
		).toEqual([{ ...move, fromEnvelopeId: null, sourceExpenseId: null }]);
	});

	it("an undo goes with its move, though both envelopes are there", () => {
		const undo = row("BudgetMovement", {
			id: "undo",
			bookId: "book",
			fromEnvelopeId: "rest",
			toEnvelopeId: null,
			revertsId: "lost",
			sourceExpenseId: null,
		});
		expect(left([...BUDGET, undo], "BudgetMovement")).toEqual([]);
	});

	it("sets what a check ties to the cleared column", () => {
		const sweeping = envelope("a", {
			leftoverRule: "SWEEP",
			leftoverSweepToId: "lost",
		});
		expect(left([...BUDGET, sweeping], "Envelope")).toContainEqual({
			...sweeping.row,
			leftoverRule: "CARRY",
			leftoverSweepToId: null,
		});
		const routed = {
			id: "x",
			budgetRouting: "ENVELOPE",
			budgetEnvelopeId: "lost",
			excludeFromAnalytics: true,
		};
		expect(
			left([user, row("ProjectParticipant", routed)], "ProjectParticipant"),
		).toEqual([
			{ ...routed, budgetRouting: "CATEGORY", budgetEnvelopeId: null },
		]);
	});

	it("the budget's side of a Wealth move stays, so no envelope gets that money back", () => {
		const moved = {
			id: "w",
			bookId: "book",
			envelopeId: "rest",
			transferId: "lost",
			sourceExpenseId: "lost",
			assetAccountId: "lost",
			amount: "50",
		};
		expect(
			left([...BUDGET, row("WealthTransfer", moved)], "WealthTransfer"),
		).toEqual([
			{
				...moved,
				transferId: null,
				sourceExpenseId: null,
				assetAccountId: null,
			},
		]);
	});

	it("the picture stays with its account, and an account without its picture shows none", () => {
		const account = (id: string, iconKind: string | null) =>
			row("AssetAccount", { id, userId: "me", balance: "12.5", iconKind });
		const picture = (accountId: string) =>
			row("AccountPicture", { accountId, image: "aaaa" });
		const cut = cutOf([
			user,
			account("shown", "IMAGE"),
			picture("shown"),
			account("bare", "IMAGE"),
			account("glyph", "GLYPH"),
			picture("lost"),
			// Its account is from an older copy, which shows another icon.
			picture("glyph"),
		]);
		expect(cut.along).toEqual({ AccountPicture: 2 });
		expect(cut.rows).toEqual([
			user,
			account("shown", "IMAGE"),
			picture("shown"),
			account("bare", null),
			account("glyph", "GLYPH"),
		]);
	});

	it("a lost budget takes everything in it along, and says so", () => {
		const cut = cutOf(without(BUDGET, book));
		expect(cut).toEqual({
			rows: [user],
			along: { Envelope: 1, BudgetMember: 1, BookPeriod: 1 },
			madeAgain: [],
			losesBudget: true,
		});
	});
});

describe("the rows that are made again", () => {
	it("the settings hold no income and no accounts", () => {
		expect(cutOf([])).toMatchObject({
			rows: [
				row("User", {
					id: "me",
					monthlyIncome: null,
					monthlyIncomeCurrency: "USD",
					defaultAccounts: null,
				}),
			],
			madeAgain: ["User"],
		});
	});

	it("the person owns the budget again", () => {
		expect(left(without(BUDGET, member), "BudgetMember")).toEqual([
			{
				id: "book",
				bookId: "book",
				userId: "me",
				role: "OWNER",
				createdAt: CREATED,
			},
		]);
	});

	it("the first period has the rate type of the next one, else the person's own", () => {
		const first = {
			id: "book",
			bookId: "book",
			fromMonth: 202603,
			startDay: 5,
			createdAt: CREATED,
		};
		const none = without(BUDGET, period);
		expect(left(none, "BookPeriod")).toEqual([{ ...first, rateType: "blue" }]);
		const later = (id: string, fromMonth: number, rateType: string) =>
			row("BookPeriod", { id, bookId: "book", fromMonth, rateType });
		const cut = cutOf([
			...none,
			later("q", 202609, "official"),
			later("p", 202606, "mep"),
		]);
		expect(cut.rows).toContainEqual(
			row("BookPeriod", { ...first, rateType: "mep" }),
		);
		expect(cut.madeAgain).toEqual(["BookPeriod"]);
	});

	it("the default envelope is whole, last, and keeps the links that lead to it", () => {
		const link = row("EnvelopeCategory", {
			id: "l",
			bookId: "book",
			envelopeId: "rest",
			categoryId: "food",
		});
		const food = row("Category", { id: "food", userId: "me" });
		const cut = cutOf([
			...without(BUDGET, ...BUDGET.filter((r) => r.table === "Envelope")),
			envelope("other"),
			food,
			link,
		]);
		const made = cut.rows.find(
			(r) => r.table === "Envelope" && r.row.id === "rest",
		);
		expect(made?.row).toMatchObject({
			bookId: "book",
			name: "Everything else",
			kind: "NONE",
			sortOrder: 4,
			leftoverRule: "CARRY",
			targetAmount: null,
		});
		// Every column in its wire form, or this throws.
		expect(toWireRow("Envelope", made?.row ?? {})).toEqual(made?.row);
		expect(cut.rows).toContainEqual(link);
		expect(cut.along).toEqual({});
	});

	it("are the same rows each time, as the person confirms the digest they saw", () => {
		const some = [user, book];
		expect(cutOf(some)).toEqual(cutOf(some));
	});
});
