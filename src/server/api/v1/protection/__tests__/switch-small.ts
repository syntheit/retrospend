/** A small protected account, and rows a phone could send back with it. */
import { randomUUID } from "node:crypto";
import type { WireRecord } from "@retrospend/api-contract/protection-rows";
import { addKeys } from "~/server/services/protection/switch-test-support";
import { adminDb, createTestUser, fixtureDb } from "~/test/pg-harness";
import { newPhone, protect } from "./switch-phone";

/** A protected account with a category, an expense in it and an empty budget. */
export async function protectedSmall() {
	const { user } = await createTestUser();
	await addKeys(user.id);
	const category = await fixtureDb.category.create({
		data: { userId: user.id, name: "Food", color: "teal" },
	});
	await fixtureDb.expense.create({
		data: {
			userId: user.id,
			title: "Lunch",
			amount: "12.50",
			currency: "ARS",
			date: new Date("2026-12-01T12:00:00Z"),
			amountInUSD: "0.01",
			exchangeRate: "1250",
			pricingSource: "manual",
			categoryId: category.id,
		},
	});
	await adminDb.budgetBook.create({
		data: {
			currency: "ARS",
			startDate: new Date("2026-01-01T00:00:00Z"),
			startMonth: 202601,
			createdById: user.id,
			members: { create: { userId: user.id } },
		},
	});
	const phone = await newPhone(user.id);
	const rows = await protect(phone);
	const of = (table: string) =>
		rows.find((r) => r.table === table) as WireRecord;
	return { userId: user.id, phone, rows, of };
}

/** An envelope with nothing set, in wire form; its id and book are the test's. */
export const ENVELOPE = {
	groupId: null,
	name: "Home",
	icon: null,
	color: null,
	kind: "MONTHLY",
	sortOrder: 1,
	targetAmount: null,
	targetMode: "REFILL",
	targetCadence: "MONTH",
	targetMonthlyAmount: null,
	targetCurrency: null,
	targetDueDate: null,
	targetRepeat: null,
	targetStartMonth: null,
	targetTemplateId: null,
	targetLiabilityId: null,
	leftoverRule: "CARRY",
	leftoverSweepToId: null,
	wealthAccountId: null,
	wealthDedicated: false,
	limitUndo: null,
	archivedAt: null,
	version: 0,
	createdAt: "2026-01-01T00:00:00.000Z",
	updatedAt: "2026-01-01T00:00:00.000Z",
};

/** An account with nothing set, in wire form. */
export const account = (userId: string, row: object) => ({
	table: "AssetAccount",
	row: {
		id: randomUUID(),
		userId,
		name: "Cash",
		type: "CASH",
		currency: "ARS",
		balance: "1",
		exchangeRate: null,
		exchangeRateType: null,
		isLiquid: false,
		interestRate: null,
		minimumPayment: null,
		dueDate: null,
		inBudget: null,
		countedUnits: "0",
		closedAt: null,
		iconKind: null,
		iconValue: null,
		version: 0,
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
		...row,
	},
});
