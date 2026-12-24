/**
 * The owner scripts skip a protected account. The first test finds the
 * scripts by searching, so one added later is covered without touching this
 * file; the others run each script as an owner runs it, in its own process.
 * migrate-to-envelopes skips inside `migrateUsers` and `rollbackRun`, which
 * legacy-migrate.pg.test.ts runs.
 */
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_CATEGORIES } from "~/lib/constants";
import {
	adminDb,
	createTestUser,
	fixtureDb,
	fixtureNameIndex,
	sealedSuite,
} from "~/test/pg-harness";
import { scanSources, withoutComments } from "~/test/source-scan";
import { REPO_ROOT } from "~/test/uiRules/paths";

/** Scripts that reach a database without the helper, and why that is safe. */
const NO_HELPER: Record<string, string> = {
	"scripts/api-v1-completeness.ts":
		"compares the router's and the contract's route names, runs no query",
	"scripts/backfill-rate-history.ts":
		"writes public exchange rates, reads no table with a user column",
	"scripts/regen-catalog-fixtures.ts":
		"builds its own empty scratch database, no account in it",
	"scripts/scan-control-chars.ts":
		"counts rows inside Postgres in a read-only transaction, no value leaves the database",
	"scripts/verify-sealing.ts":
		"read only, prints counts; it looks for plaintext left behind, so it has to see every account",
	"scripts/backup-db.sh":
		"copies the whole database to a backup file and changes nothing",
	"scripts/sync-dev-db.sh":
		"copies the whole database to the dev one, and only reads the source",
	"scripts/db-owner/database.mjs": "roles, grants and ownership only",
	"scripts/db-owner/roles.mjs": "roles, grants and ownership only",
	"scripts/db-owner/window.mjs": "roles, grants and ownership only",
};

/** A client of its own, server code (which holds the app's), or a shell client. */
const OPENS_DB =
	/new\s+PrismaClient\s*\(|["']pg["']|["'](?:~|(?:\.\.\/)+src)\/server\/|\bpsql\b|\bpg_dump\b/;
const CALLS_HELPER = /\bunprotectedAmong\s*\(/;

const codeOf = (file: string) => withoutComments(readFileSync(file, "utf8"));

/** Whether the script, or a module it imports itself, calls the helper. */
function skipsProtected(file: string): boolean {
	const code = codeOf(file);
	if (CALLS_HELPER.test(code)) return true;
	return [...code.matchAll(/from\s+["']([^"']+)["']/g)].some(
		([, from = ""]) => {
			const path = from.startsWith("~/")
				? join(REPO_ROOT, "src", `${from.slice(2)}.ts`)
				: join(dirname(file), `${from}.ts`);
			// The helper's own file defines it: importing it is not calling it.
			return (
				!path.endsWith("/protection/unprotected.ts") &&
				existsSync(path) &&
				CALLS_HELPER.test(codeOf(path))
			);
		},
	);
}

const MIDNIGHT = new Date("2026-03-01T00:00:00Z");
const pass = (...names: string[]) =>
	Object.fromEntries(names.map((n) => [n, process.env[n]]));

/**
 * A script's idle pool keeps its process alive for up to 30 seconds after its
 * work is done. This turns on pg-pool's own `allowExitOnIdle` in the child, so
 * it ends when the script does.
 */
const EXIT_WHEN_IDLE =
	"--import=data:text/javascript,Object.defineProperty(Object.prototype,'allowExitOnIdle',{value:true,writable:true})";

function run(script: string, args: string[] = [], env = {}) {
	const out = spawnSync("node_modules/.bin/tsx", [script, ...args], {
		cwd: REPO_ROOT,
		encoding: "utf8",
		env: {
			NODE_ENV: "test",
			// Some scripts load .env: a developer's settings must not reach them here.
			DOTENV_CONFIG_PATH: "/dev/null",
			NODE_OPTIONS: EXIT_WHEN_IDLE,
			...pass("PATH", "DATABASE_URL"),
			...env,
		},
	});
	const text = out.stdout + out.stderr;
	expect(out.error, text).toBeUndefined();
	return { status: out.status, text };
}

/** For a script on the app's own client, which needs the app's settings. */
const runOnApp = (script: string, args: string[] = [], env = {}) =>
	run(script, args, {
		...pass("BETTER_AUTH_SECRET", "DATA_KEYS_WRITE", "DATA_MASTER_KEY"),
		...env,
	});

/** An account with one row that each script would change. */
async function account(state: "OFF" | "ON") {
	const { user } = await createTestUser();
	const userId = user.id;
	const expense = await fixtureDb.expense.create({
		data: {
			userId,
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
	// An old default, which the migration merges into Transport.
	await fixtureDb.category.create({
		data: {
			userId,
			name: "Gas",
			color: "slate",
			nameIndex: await fixtureNameIndex(userId, "Gas"),
		},
	});
	const asset = await fixtureDb.assetAccount.create({
		data: {
			// The script prints the first 8 characters; cuids made together share them.
			id: randomUUID(),
			userId,
			name: "Savings",
			type: "CASH",
			currency: "ARS",
			balance: "1000",
		},
	});
	// Worth more in USD than in ARS: the inverted rate the scripts look for.
	await adminDb.assetSnapshot.create({
		data: {
			accountId: asset.id,
			userId,
			date: MIDNIGHT,
			balance: "1000",
			balanceInUSD: "1430000",
		},
	});
	if (state === "ON")
		await adminDb.user.update({
			where: { id: userId },
			data: { protectionState: "ON" },
		});
	return {
		user,
		asset,
		expense: () =>
			adminDb.expense.findUniqueOrThrow({
				where: { id: expense.id },
				select: { amountInUSD: true, date: true },
			}),
		usd: async () =>
			Number(
				(await adminDb.assetSnapshot.findFirstOrThrow({ where: { userId } }))
					.balanceInUSD,
			),
		// Names stay out: they may be sealed.
		categories: () =>
			adminDb.category.findMany({
				where: { userId },
				orderBy: { id: "asc" },
				select: { id: true, color: true, nameIndex: true, version: true },
			}),
	};
}

describe("owner scripts and protection", () => {
	let on: Awaited<ReturnType<typeof account>>;
	let off: Awaited<ReturnType<typeof account>>;
	let others: string[] = [];

	beforeAll(async () => {
		// The scripts run over every account, and this database holds those of the
		// files that ran before: protected for now, they are left alone too.
		others = (
			await adminDb.user.findMany({
				where: { protectionState: "OFF" },
				select: { id: true },
			})
		).map((u) => u.id);
		await adminDb.user.updateMany({
			where: { id: { in: others } },
			data: { protectionState: "ON" },
		});
	});
	beforeEach(async () => {
		if (off) others.push(off.user.id);
		await adminDb.user.updateMany({
			where: { protectionState: "OFF" },
			data: { protectionState: "ON" },
		});
		[on, off] = [await account("ON"), await account("OFF")];
	});
	afterAll(async () => {
		await adminDb.user.updateMany({
			where: { id: { in: others } },
			data: { protectionState: "OFF" },
		});
	});

	it("P26: every script that reaches a database skips protected accounts, or says why it need not", () => {
		const reaching = scanSources({
			roots: ["scripts", "prisma/scripts"],
			include: /\.(ts|tsx|js|mjs|cjs|sh|py)$/,
		}).filter((file) => OPENS_DB.test(codeOf(file)));
		const without = reaching
			.filter((file) => !skipsProtected(file))
			.map((file) => file.slice(REPO_ROOT.length + 1));
		expect(without.sort()).toEqual(Object.keys(NO_HELPER).sort());
	});

	it("P26: repair-amount-in-usd leaves a protected account's amounts alone", async () => {
		const out = run("scripts/repair-amount-in-usd.ts", ["--apply"]);
		expect(out.status, out.text).toBe(0);
		expect(Number((await off.expense()).amountInUSD)).toBe(10);
		expect(Number((await on.expense()).amountInUSD)).toBe(99);
	});

	it("P26: repair-import-dates refuses a protected account", async () => {
		const repair = (userId: string) =>
			run("scripts/repair-import-dates.ts", [
				"--user",
				userId,
				"--tz",
				"America/Argentina/Buenos_Aires",
				"--apply",
			]);
		const done = repair(off.user.id);
		expect(done.status, done.text).toBe(0);
		// Midnight in Buenos Aires is 03:00 UTC.
		expect((await off.expense()).date).toEqual(
			new Date("2026-03-01T03:00:00Z"),
		);

		const refused = repair(on.user.id);
		expect(refused.status, refused.text).toBe(1);
		expect((await on.expense()).date).toEqual(MIDNIGHT);
	});

	it("P26: fix-wealth-data does not look at a protected account's snapshots", () => {
		const out = run("scripts/fix-wealth-data.ts");
		expect(out.status, out.text).toBe(0);
		expect(out.text).toContain(`Asset ${off.asset.id.slice(0, 8)}`);
		expect(out.text).not.toContain(`Asset ${on.asset.id.slice(0, 8)}`);
	});

	it("P26: fix-wealth-corruption leaves a protected account's snapshots alone", async () => {
		await adminDb.exchangeRate.create({
			data: {
				date: MIDNIGHT,
				currency: "ARS",
				type: "official",
				rate: "1000",
			},
		});
		const out = runOnApp("prisma/scripts/fix-wealth-corruption.ts");
		expect(out.status, out.text).toBe(0);
		// ARS 1,000 at 1,000 per USD.
		expect(await off.usd()).toBe(1);
		expect(await on.usd()).toBe(1430000);
		expect(out.text).toContain("Total scanned: 1\n");
	});

	it("P26: sync-default-categories adds nothing to a protected account", async () => {
		const before = await on.categories();
		const out = runOnApp("scripts/sync-default-categories.ts");
		expect(out.status, out.text).toBe(0);
		expect((await off.categories()).length).toBeGreaterThanOrEqual(
			DEFAULT_CATEGORIES.length,
		);
		expect(await on.categories()).toEqual(before);
		expect(out.text).not.toContain(on.user.username);
	});

	it("P26: migrate-default-categories leaves a protected account's categories alone", async () => {
		const [before, gas] = [await on.categories(), await off.categories()];
		const out = runOnApp("scripts/migrate-default-categories.ts");
		expect(out.status, out.text).toBe(0);
		const after = (await off.categories()).map((c) => c.id);
		expect(after).not.toContain(gas[0]?.id);
		expect(after.length).toBeGreaterThan(1);
		expect(await on.categories()).toEqual(before);
	});

	it("P26: verify-categories does not count or show a protected account's categories", () => {
		const out = runOnApp("scripts/verify-categories.ts");
		expect(out.status, out.text).toBe(0);
		// `off` is the one unprotected account in this database.
		expect(out.text).toContain("distribution across 1 users");
		expect(out.text).toContain("Total users: 1\n");
		expect(out.text.match(/^User: .*$/gm)).toEqual([
			`User: ${off.user.username}`,
		]);
	});

	// In the sealed suite every category has its index already.
	it.skipIf(sealedSuite)(
		"P26: backfill-category-name-index leaves a protected account without one",
		async () => {
			try {
				const out = runOnApp(
					"scripts/backfill-category-name-index.ts",
					["--apply"],
					{ DATA_MASTER_KEY: randomBytes(32).toString("hex") },
				);
				expect(out.status, out.text).toBe(0);
				expect(out.text).toContain(
					"Categories without a name index: 1, for 1 users",
				);
				expect((await off.categories())[0]?.nameIndex).not.toBeNull();
				expect((await on.categories())[0]?.nameIndex).toBeNull();
				expect(out.text).toContain("Categories still without a name index: 0");
			} finally {
				// Made with a key no later file has.
				await adminDb.$executeRaw`DELETE FROM keystore."user_data_key"
					WHERE "userId" IN (${on.user.id}, ${off.user.id})`;
			}
		},
	);
});
