/**
 * The owner scripts that touch personal money rows, run as an owner runs them
 * (their own process, with DATABASE_URL alone), skip a protected account.
 */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { adminDb, createTestUser, fixtureDb } from "~/test/pg-harness";
import { REPO_ROOT } from "~/test/uiRules/paths";

const MIDNIGHT = new Date("2026-03-01T00:00:00Z");

function run(script: string, ...args: string[]) {
	const out = spawnSync(
		"node_modules/.bin/tsx",
		[`scripts/${script}`, ...args],
		{
			cwd: REPO_ROOT,
			encoding: "utf8",
			env: {
				NODE_ENV: "test",
				PATH: process.env.PATH,
				DATABASE_URL: process.env.DATABASE_URL,
			},
		},
	);
	return { status: out.status, text: out.stdout + out.stderr };
}

/** An account with one row that each script would repair. */
async function account(state: "OFF" | "ON") {
	const { user } = await createTestUser();
	const expense = await fixtureDb.expense.create({
		data: {
			userId: user.id,
			title: "Import",
			amount: "10",
			currency: "USD",
			// A USD expense is worth its amount: 99 is what the repair fixes.
			exchangeRate: "1",
			amountInUSD: "99",
			date: MIDNIGHT,
			pricingSource: "IMPORT",
		},
	});
	const asset = await fixtureDb.assetAccount.create({
		data: {
			// The script prints the first 8 characters; cuids made together share them.
			id: randomUUID(),
			userId: user.id,
			name: "Savings",
			type: "CASH",
			currency: "ARS",
			balance: "1000",
		},
	});
	// Worth more in USD than in ARS: the inverted rate the script looks for.
	await adminDb.assetSnapshot.create({
		data: {
			accountId: asset.id,
			userId: user.id,
			date: MIDNIGHT,
			balance: "1000",
			balanceInUSD: "1430000",
		},
	});
	if (state === "ON")
		await adminDb.$executeRaw`UPDATE "user" SET "protectionState" = 'ON' WHERE "id" = ${user.id}`;
	const row = () =>
		adminDb.expense.findUniqueOrThrow({
			where: { id: expense.id },
			select: { amountInUSD: true, date: true },
		});
	return { user, asset, row };
}

describe("owner scripts and protection", () => {
	let on: Awaited<ReturnType<typeof account>>;
	let off: Awaited<ReturnType<typeof account>>;
	beforeAll(async () => {
		[on, off] = [await account("ON"), await account("OFF")];
	});

	it("repair-amount-in-usd leaves a protected account's amounts alone", async () => {
		const out = run("repair-amount-in-usd.ts", "--apply");
		expect(out.status, out.text).toBe(0);
		expect(Number((await off.row()).amountInUSD)).toBe(10);
		expect(Number((await on.row()).amountInUSD)).toBe(99);
	});

	it("repair-import-dates refuses a protected account", async () => {
		const args = ["--tz", "America/Argentina/Buenos_Aires", "--apply"];
		const done = run("repair-import-dates.ts", "--user", off.user.id, ...args);
		expect(done.status, done.text).toBe(0);
		// Midnight in Buenos Aires is 03:00 UTC.
		expect((await off.row()).date).toEqual(new Date("2026-03-01T03:00:00Z"));

		const refused = run(
			"repair-import-dates.ts",
			"--user",
			on.user.id,
			...args,
		);
		expect(refused.status, refused.text).toBe(1);
		expect((await on.row()).date).toEqual(MIDNIGHT);
	});

	it("fix-wealth-data does not look at a protected account's snapshots", () => {
		const out = run("fix-wealth-data.ts");
		expect(out.status, out.text).toBe(0);
		expect(out.text).toContain(`Asset ${off.asset.id.slice(0, 8)}`);
		expect(out.text).not.toContain(`Asset ${on.asset.id.slice(0, 8)}`);
	});
});
