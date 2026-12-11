/**
 * An asset account may hold zero or go below zero (an overdraft), through the
 * web's Update balance route. ARS home, one CASH account opened at ARS 5,000.
 *
 * Hand-derived: with that account alone, net worth is the balance.
 * - Update to -12,345.67: balance, today's snapshot and net worth are all
 *   -12,345.67 (ARS 1,234,567 minor units below zero).
 * - Update to 0: all three are 0.
 * - Undo is a second write of the prior balance, 5,000: the account, its
 *   snapshot and net worth are 5,000 again, exactly.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { createCallerFactory } from "~/server/api/trpc";
import { adminDb, fixtureDb } from "~/test/pg-harness";
import { makeSession } from "~/test/trpc-test-utils";
import { wealthRouter } from "../../api/routers/wealth";
import { WealthService } from "../wealth.service";
import { arsUser, openAccount, seedArsRates } from "./test-fixtures";

beforeAll(seedArsRates);

async function setup() {
	const { user } = await arsUser();
	const wealth = createCallerFactory(wealthRouter)({
		session: makeSession({ id: user.id }),
		db: adminDb,
		headers: new Headers(),
	});
	const id = await openAccount(user.id, "Galicia", "CASH", "ARS", 5000);
	const dashboard = () =>
		new WealthService(adminDb).getDashboardSummary(user.id, "ARS");
	const row = () => fixtureDb.assetAccount.findUniqueOrThrow({ where: { id } });
	/** The newest snapshot of the account: what a later read of its history starts from. */
	const snapshot = async () =>
		(
			await fixtureDb.assetSnapshot.findMany({
				where: { accountId: id },
				orderBy: { date: "desc" },
				take: 1,
			})
		)[0];
	const update = (newBalance: number) =>
		wealth.updateAssetBalance({ assetId: id, newBalance });
	return { id, dashboard, row, snapshot, update };
}

describe("an asset account below zero or at zero", () => {
	it("saves an overdraft, and Undo restores the exact balance and net worth", async () => {
		const { dashboard, row, snapshot, update } = await setup();
		expect((await dashboard()).totalNetWorth).toBe(5000);

		await update(-12345.67);
		expect((await row()).balance.toString()).toBe("-12345.67");
		expect((await snapshot())?.balance.toString()).toBe("-12345.67");
		const owed = await dashboard();
		expect(owed.totalNetWorth).toBeCloseTo(-12345.67, 2);
		expect(owed.history.at(-1)?.amount).toBeCloseTo(-12345.67, 2);
		expect(owed.assets[0]?.balance).toBeCloseTo(-12345.67, 2);

		await update(5000);
		expect((await row()).balance.toString()).toBe("5000");
		expect((await snapshot())?.balance.toString()).toBe("5000");
		expect((await dashboard()).totalNetWorth).toBe(5000);
	});

	it("saves zero, and Undo restores the exact balance and net worth", async () => {
		const { dashboard, row, snapshot, update } = await setup();
		await update(0);
		expect((await row()).balance.toString()).toBe("0");
		expect((await snapshot())?.balance.toString()).toBe("0");
		const empty = await dashboard();
		expect(empty.totalNetWorth).toBe(0);
		expect(empty.history.at(-1)?.amount).toBe(0);

		await update(5000);
		expect((await row()).balance.toString()).toBe("5000");
		expect((await dashboard()).totalNetWorth).toBe(5000);
	});
});
