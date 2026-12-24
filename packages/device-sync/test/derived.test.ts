/** The columns nobody writes by hand, held to what the trigger of the device database moves. */
import { expect, it } from "vitest";
import type { PrismaClient } from "~prisma";
import { follows, LEG_MOVES } from "../src/derived";
import { newDeviceDb, wholeRow } from "./fake-db";

it("names exactly the columns a leg moves when it comes, changes and goes", async () => {
	const at = "2026-12-24T00:00:00.000Z";
	const db = newDeviceDb();
	db.load([
		wholeRow("User", { id: "u", name: "A", username: "a", email: "a@x" }),
		wholeRow("AssetAccount", {
			id: "a",
			userId: "u",
			name: "Cash",
			type: "CASH",
			currency: "EUR",
			balance: "100",
			countedUnits: "0",
			version: 3,
		}),
		wholeRow("Expense", {
			id: "e",
			userId: "u",
			title: "Pay",
			amount: "10",
			currency: "EUR",
			amountInUSD: "11",
			exchangeRate: "1.1",
			pricingSource: "test",
		}),
		wholeRow("AssetSnapshot", {
			id: "s",
			accountId: "a",
			userId: "u",
			date: at,
			balance: "100",
			balanceInUSD: "110",
			currency: "EUR",
			recordedAt: at,
		}),
	]);
	const client = db.client as unknown as PrismaClient;
	const moved = new Map<string, Set<string>>();
	const watch = async (work: () => Promise<unknown>) => {
		const from = db.begin();
		await work();
		for (const { table, before, after } of db.changesSince(from))
			for (const column of Object.keys(before && after ? after : {}))
				if (before?.[column] !== after?.[column] && table !== "AccountLeg")
					moved.set(table, (moved.get(table) ?? new Set()).add(column));
		from.commit();
	};
	const where = { id: "l" };
	await watch(() =>
		client.accountLeg.create({
			data: {
				...where,
				userId: "u",
				accountId: "a",
				expenseId: "e",
				currency: "EUR",
				amount: "10",
				countedUnits: "4",
				date: new Date(at),
				source: "INCOME",
				createdAt: new Date(at),
			},
		}),
	);
	await watch(() =>
		client.accountLeg.update({
			where,
			data: { amount: "20", countedUnits: "7" },
		}),
	);
	await watch(() => client.accountLeg.delete({ where }));
	expect(
		Object.fromEntries(
			[...moved].map(([t, columns]) => [t, [...columns].sort()]),
		),
	).toEqual(
		Object.fromEntries(
			Object.entries(LEG_MOVES).map(([t, columns]) => [t, [...columns].sort()]),
		),
	);
	expect(follows("AssetAccount", "name")).toBe(false);
});
