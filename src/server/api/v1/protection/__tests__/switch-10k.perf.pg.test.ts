/**
 * Turning protection on and off for a large ledger: the parity harness's
 * 10,000 expenses, 3,000 legs and 500 shares, plus a row in every other table.
 * It asserts that both commits go through and logs how long they take and how
 * long they hold the two locks someone else can wait for: the person's user row
 * (every personal write, and a shared write that marks their budget) and a
 * shared row that links to their category (an edit of that share). The holds
 * are measured by the database, on a connection of its own, so the server's
 * busy event loop does not skew them.
 */
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
	addKeys,
	cleanUpKeys,
} from "~/server/services/protection/switch-test-support";
import { P13_PROFILES } from "~/test/device-ledger";
import { LARGE_SIZE, seedParityLedger } from "~/test/parity/ledger";
import {
	dropParityRates,
	type RateSeed,
	seedParityRates,
} from "~/test/parity/rates";
import { type SharedLinks, seedRest } from "~/test/parity/seed-rest";
import { adminDb, sealedSuite } from "~/test/pg-harness";
import {
	digest,
	exportAll,
	newPhone,
	type Phone,
	stage,
	turnOff,
	turnOn,
	upload,
} from "./switch-phone";

vi.setConfig({ testTimeout: 600_000, hookTimeout: 900_000 });

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined, getAll: () => [] }),
}));
vi.mock("~/env", async (importOriginal) => {
	const actual = await importOriginal<typeof import("~/env")>();
	return {
		...actual,
		env: new Proxy(actual.env, {
			get: (target, key) =>
				key === "ADVANCED_PROTECTION_ENABLED" ? true : Reflect.get(target, key),
		}),
	};
});

/** Tries the row's lock every few milliseconds until it was held and is free again; resolves to the milliseconds between. */
async function holdOf(table: string, id: string): Promise<number> {
	const client = new Client({ connectionString: process.env.DATABASE_URL });
	await client.connect();
	const held = new Promise<number>((resolve) =>
		client.on("notice", ({ message }) => {
			if (message?.startsWith("held ")) resolve(Number(message.slice(5)));
		}),
	);
	await client.query(`DO $$
		DECLARE since timestamptz; free boolean;
		BEGIN
			LOOP
				BEGIN
					PERFORM 1 FROM "${table}" WHERE "id" = '${id}' FOR SHARE NOWAIT;
					free := true;
				EXCEPTION WHEN lock_not_available THEN
					free := false;
				END;
				COMMIT;
				IF NOT free AND since IS NULL THEN since := clock_timestamp(); END IF;
				EXIT WHEN free AND since IS NOT NULL;
				PERFORM pg_sleep(0.005);
			END LOOP;
			RAISE NOTICE 'held %', round(extract(epoch FROM clock_timestamp() - since) * 1000);
		END $$`);
	await client.end();
	return held;
}

describe.skipIf(sealedSuite)("the switch at 10,000 expenses", () => {
	let rates: RateSeed;
	let phone: Phone;
	let links: SharedLinks;

	beforeAll(async () => {
		rates = await seedParityRates(1);
		const ledger = await seedParityLedger({
			seed: 20261224,
			size: LARGE_SIZE,
			profile: P13_PROFILES["ARS home, alias zone, official default"] as never,
			clocks: [new Date("2026-10-15T15:00:00Z")],
		});
		links = await seedRest(ledger);
		await addKeys(ledger.userId);
		phone = await newPhone(ledger.userId);
	});
	afterAll(async () => {
		await dropParityRates(rates);
		await cleanUpKeys();
	});

	/** Runs a commit beside the two lock watchers. */
	async function timed(run: () => Promise<Response>) {
		const holds = Promise.all([
			holdOf("user", phone.userId),
			holdOf("split_participant", links.shareId),
		]);
		const started = performance.now();
		const res = await run();
		const totalMs = Math.round(performance.now() - started);
		expect(res.status, await res.text()).toBe(200);
		const [userRowMs, sharedRowMs] = await holds;
		return { totalMs, userRowMs, sharedRowMs };
	}

	it("turns on and off inside the commit's limit", async () => {
		const rows = await exportAll(phone);
		expect(rows.length).toBeGreaterThan(14_000);
		// In parts, or the vault's limit of 30 batches a minute stops it.
		for (let i = 0; i < rows.length; i += 8_000)
			await upload(phone, rows.slice(i, i + 8_000));
		// Reading the vault back is turn-off.pg.test.ts's; it would wait for every
		// transaction open on the server.
		const text = await digest(rows);
		const on = await timed(() => turnOn(phone, text));
		expect(
			await adminDb.expense.count({ where: { userId: phone.userId } }),
		).toBe(0);
		await stage(phone, rows);
		const off = await timed(() => turnOff(phone, rows));
		console.info(
			`[switch-10k] ${JSON.stringify({ rows: rows.length, on, off })}`,
		);
		expect(Math.max(on.totalMs, off.totalMs)).toBeLessThan(60_000);
	});
});
