/**
 * Rows that tie on what a list sorts by come back in one order, the order of
 * their ids, on Postgres and on a phone alike. Every row here is written with
 * its id descending and the same dates, so a reader without the tie break
 * answers them the way they were written: c, b, a.
 */
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { createTestUser, fixtureDb } from "~/test/pg-harness";
import type { PrismaClient } from "~prisma";
import { accountItemsIn } from "../api-v1/accounts/items";
import { snapshotExpense } from "../entry/expense-snapshot";
import { loadDashboardLegs } from "./dashboard-legs";
import { exportAccountsCsv } from "./manage";
import { accountViewIn } from "./view";

const WHEN = new Date("2026-10-01T00:00:00.000Z");
const run = randomUUID();
const idOf = (letter: string) => `${letter}-${run}`;
const WRITTEN = ["c", "b", "a"];
const letters = (ids: readonly string[]) => ids.map((id) => id[0]);

let userId: string;
let db: PrismaClient;

beforeAll(async () => {
	const made = await createTestUser();
	userId = made.user.id;
	db = made.db as PrismaClient;
	for (const letter of WRITTEN)
		await fixtureDb.assetAccount.create({
			data: {
				id: idOf(letter),
				userId,
				name: `Account ${letter}`,
				type: "CASH",
				currency: "USD",
				balance: "10",
				createdAt: WHEN,
			},
		});
	const tie = { userId, accountId: idOf("a"), createdAt: WHEN };
	for (const letter of WRITTEN) {
		await fixtureDb.accountLeg.create({
			data: {
				...tie,
				id: idOf(letter),
				currency: "USD",
				amount: "1",
				date: WHEN,
				source: "BALANCE_UPDATE",
			},
		});
		await fixtureDb.assetRateType.create({
			data: { ...tie, id: idOf(letter), from: WHEN, type: `type-${letter}` },
		});
	}
});

describe("rows that tie are listed by id", () => {
	it("accounts made at one time, in the list and in the CSV", async () => {
		const { accounts } = await accountItemsIn(db, userId);
		expect(letters(accounts.map((a) => a.id))).toEqual(["a", "b", "c"]);
		const { csv } = await exportAccountsCsv(db, userId);
		expect(csv.match(/Account [abc]/g)).toEqual([
			"Account a",
			"Account b",
			"Account c",
		]);
	});

	it("an account's moves (newest first) and rate switches of one day", async () => {
		const view = await accountViewIn(db, userId, idOf("a"));
		expect(letters(view.legs.map((l) => l.id))).toEqual(["c", "b", "a"]);
		expect(view.rateTypeHistory.map((r) => r.type)).toEqual([
			"type-a",
			"type-b",
			"type-c",
		]);
	});

	it("the last of one day's rate switches is the one in force", async () => {
		const legs = await loadDashboardLegs(db, userId);
		expect(legs.typeOn(idOf("a"), "2026-10-02")).toBe("type-c");
	});

	it("an expense's parts, after the expense itself", async () => {
		const expense = {
			userId,
			title: "Sofa",
			amount: "10",
			currency: "USD",
			exchangeRate: "1",
			amountInUSD: "10",
			pricingSource: "MANUAL",
			date: new Date(),
		};
		await fixtureDb.expense.create({
			data: { ...expense, id: idOf("p"), isAmortizedParent: true },
		});
		for (const letter of WRITTEN)
			await fixtureDb.expense.create({
				data: {
					...expense,
					id: idOf(letter),
					isAmortizedChild: true,
					parentId: idOf("p"),
				},
			});
		const { rows } = await snapshotExpense(db, userId, idOf("p"));
		expect(letters(rows.map((r) => r.id as string))).toEqual([
			"p",
			"a",
			"b",
			"c",
		]);
	});
});
