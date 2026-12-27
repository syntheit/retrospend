/**
 * Owner scripts never change or print a protected account's personal data.
 * Every file under scripts/ and prisma/scripts/ is listed below, as guarded
 * (a named file calls the helper that skips protected accounts) or as exempt
 * with the reason, and a file that is on neither list, or is gone, fails. That
 * a call is there does not prove what it skips, so each guarded script is also
 * run as an owner runs it, in its own process; migrate-to-envelopes skips
 * inside `migrateUsers` and `rollbackRun`, which legacy-migrate.pg.test.ts runs.
 */
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_CATEGORIES } from "~/lib/constants";
import {
	adminDb,
	createTestUser,
	fixtureDb,
	fixtureNameIndex,
	sealedSuite,
} from "~/test/pg-harness";
import { endsWithProtectionOff } from "~/test/protected-accounts";
import { scanSources, withoutCommentsAndStrings } from "~/test/source-scan";
import { REPO_ROOT } from "~/test/uiRules/paths";
import { Prisma } from "~prisma";

endsWithProtectionOff();

const ENVELOPE_BATCH = "src/server/services/envelope/legacy-migrate.batch.ts";

/** Each script that works on accounts, with the file that calls the helper. */
const GUARDED: Record<string, string> = {
	"prisma/scripts/fix-wealth-corruption.ts":
		"prisma/scripts/fix-wealth-corruption.ts",
	"scripts/backfill-category-name-index.ts":
		"scripts/backfill-category-name-index.ts",
	"scripts/fix-wealth-data.ts": "scripts/fix-wealth-data.ts",
	"scripts/migrate-default-categories.ts":
		"scripts/migrate-default-categories.ts",
	// Its every mode runs through this module, whose own tests cover the skip.
	"scripts/migrate-to-envelopes.ts": ENVELOPE_BATCH,
	"scripts/repair-amount-in-usd.ts": "scripts/repair-amount-in-usd.ts",
	"scripts/repair-import-dates.ts": "scripts/repair-import-dates.ts",
	"scripts/sync-default-categories.ts": "scripts/sync-default-categories.ts",
	"scripts/verify-categories.ts": "scripts/verify-categories.ts",
};

const OWNER_ROLE = "roles, grants and ownership; reads no table of the app";
const MIGRATIONS =
	"runs the migrations; what one changes is settled in that migration's own review";
const NO_DATABASE = "opens no database";

/** Every other file there, and why it cannot change or print personal data. */
const EXEMPT: Record<string, string> = {
	"scripts/scan-control-chars.ts":
		"read only; prints counts per column, and an error's code",
	"scripts/verify-sealing.ts":
		"read only; prints counts per column, and an error's code; it looks for plaintext left behind, so it has to see every account",
	"scripts/one-time-password.ts":
		"sets one account's password and refuses a protected account itself (sign-in-scripts.pg.test.ts runs it); prints the new password, never an address",
	"scripts/sign-in-secret.ts":
		"opens no database; asks a server's prelogin over HTTP and prints the sign-in secret derived from the address and password it was given, for api-smoke.sh, and an error's message",
	"scripts/end-browser-sessions.ts":
		"ends sessions and changes nothing else; prints a count",
	"scripts/not-as-app.ts":
		"the check the other scripts import first; opens no database and prints one fixed sentence",
	"scripts/backup-db.sh":
		"copies the whole database to a file; prints its name and size",
	"scripts/sync-dev-db.sh":
		"copies the whole database over the local dev one, only reads the source; prints an error's code",
	"scripts/backfill-rate-history.ts":
		"public exchange rates; no table with a user column",
	"scripts/regen-catalog-fixtures.ts": "builds its own empty scratch database",
	"scripts/api-smoke.sh":
		"signs in to a test server over HTTP as the account it is given",
	"scripts/db-owner/bootstrap.mjs": OWNER_ROLE,
	"scripts/db-owner/cli.mjs": MIGRATIONS,
	"scripts/db-owner/database.mjs": OWNER_ROLE,
	"scripts/db-owner/handover.mjs": OWNER_ROLE,
	"scripts/db-owner/index.mjs": OWNER_ROLE,
	"scripts/db-owner/migrate.mjs": MIGRATIONS,
	"scripts/db-owner/roles.mjs": OWNER_ROLE,
	"scripts/db-owner/window.mjs": OWNER_ROLE,
	"scripts/api-v1-completeness.map.ts": NO_DATABASE,
	"scripts/api-v1-completeness.ts": "compares route names, runs no query",
	"scripts/check-entrypoint-perms.sh": NO_DATABASE,
	"scripts/check-release-drop.mjs": NO_DATABASE,
	"scripts/crypto-vectors.py": NO_DATABASE,
	"scripts/db-owner/constants.mjs": NO_DATABASE,
	"scripts/db-owner/env.mjs": NO_DATABASE,
	"scripts/db-owner/password.mjs": NO_DATABASE,
	"scripts/db-owner/vectors.json": NO_DATABASE,
	"scripts/gen-account-icons.mjs": NO_DATABASE,
	"scripts/generate-crypto-icons-list.mjs": NO_DATABASE,
	"scripts/next-build.mjs": NO_DATABASE,
};

const codeOf = (file: string) =>
	withoutCommentsAndStrings(readFileSync(join(REPO_ROOT, file), "utf8"));

const TITLE = "Kiosco de Palermo";
const ACCOUNT_NAME = "Colchón";
const MIDNIGHT = new Date("2026-03-01T00:00:00Z");
const pass = (...names: string[]) =>
	Object.fromEntries(names.map((n) => [n, process.env[n]]));

/** Less than the 30 seconds a pool left open holds a script after its work. */
const LONGEST_RUN_MS = 20_000;

function run(script: string, args: string[] = [], env = {}) {
	const out = spawnSync("node_modules/.bin/tsx", [script, ...args], {
		cwd: REPO_ROOT,
		encoding: "utf8",
		timeout: LONGEST_RUN_MS,
		env: {
			NODE_ENV: "test",
			// Some scripts load .env: a developer's settings must not reach them here.
			DOTENV_CONFIG_PATH: "/dev/null",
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
			title: TITLE,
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
			name: ACCOUNT_NAME,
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
				select: { id: true, amountInUSD: true, date: true },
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
			// Turning on takes these with it, and the database holds an account to that.
			data: {
				protectionState: "ON",
				monthlyIncome: null,
				monthlyIncomeCurrency: "USD",
				defaultAccounts: Prisma.DbNull,
			},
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

	it("P26: every file in the script folders is listed, as guarded or as exempt", () => {
		const files = scanSources({
			roots: ["scripts", "prisma/scripts"],
			include: /./,
		}).map((file) => file.slice(REPO_ROOT.length + 1));
		const listed = [...Object.keys(GUARDED), ...Object.keys(EXEMPT)];
		expect(files.sort()).toEqual(listed.sort());
	});

	it.each(Object.entries(GUARDED))(
		"P26: %s is guarded by a call to the helper in %s",
		(script, guard) => {
			expect(codeOf(guard)).toMatch(/\bunprotectedAmong\s*\(/);
			if (guard !== script)
				expect(readFileSync(join(REPO_ROOT, script), "utf8")).toContain(
					`from "../${guard.replace(/\.ts$/, "")}"`,
				);
		},
	);

	it.each([
		["scripts/scan-control-chars.ts", "Scan failed (3D000)"],
		["scripts/verify-sealing.ts", "Verify failed (3D000)"],
	])(
		"P26: %s prints counts, and only the code of an error",
		(script, failed) => {
			const { text } = run(script);
			expect(text).toMatch(/expense\.title +\d/);
			for (const personal of [
				TITLE,
				ACCOUNT_NAME,
				on.user.id,
				on.user.email,
				on.user.username,
			])
				expect(text).not.toContain(personal);

			// A database that does not exist: Postgres names it in the message.
			const url = new URL(process.env.DATABASE_URL as string);
			url.pathname = "/no_such_database";
			const error = run(script, [], { DATABASE_URL: url.href });
			expect(error.text.trim()).toBe(failed);
		},
	);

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
		// What it prints of an account it works on, and must not of the other.
		expect(done.text).toContain((await off.expense()).id);
		expect(done.text).toContain(MIDNIGHT.toISOString());
		// Midnight in Buenos Aires is 03:00 UTC.
		expect((await off.expense()).date).toEqual(
			new Date("2026-03-01T03:00:00Z"),
		);

		const refused = repair(on.user.id);
		expect(refused.status, refused.text).toBe(1);
		expect((await on.expense()).date).toEqual(MIDNIGHT);
		expect(refused.text).not.toContain((await on.expense()).id);
		expect(refused.text).not.toContain(MIDNIGHT.toISOString());
		expect(refused.text).not.toMatch(/imported expenses/);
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
		expect(out.text).toContain("Found 1 users to process");
		expect(out.text).toContain(off.user.username);
		expect(out.text).not.toContain(on.user.username);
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
