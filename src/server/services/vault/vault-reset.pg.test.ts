/**
 * sync_reset() and the sealed record store (20261116200000_sync_reset_restamps_vault).
 * After a restore into a new cluster, vault rows keep the txids of the old
 * cluster, above the new counter, and the reader hides everything at or above
 * the oldest open transaction. The reset restamps them. The plant is a row
 * written with the stamping trigger switched off and a txid far above the
 * counter, which is what a restored row looks like.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { userTransaction } from "~/server/db-tx";
import { SyncResetRequiredError } from "~/server/services/sync/changes";
import { checkSyncRestore } from "~/server/services/sync/restore";
import { until } from "~/server/services/sync/sync-test-support";
import { adminDb, createTestUser } from "~/test/pg-harness";
import { inRolledBackTransaction } from "~/test/rolled-back-sql";
import { REPO_ROOT } from "~/test/uiRules/paths";
import { readVaultChanges } from "./vault.service";
import { addKeySet, clearVault } from "./vault-db-support";
import { contextOf, type Sealer, sealer } from "./vault-test-support";

const NAME = "20261116200000_sync_reset_restamps_vault";
const read = (path: string) => readFileSync(join(REPO_ROOT, path), "utf8");

let seal: Sealer;
beforeAll(async () => {
	seal = await sealer();
	// A worker's database is a clone of the template: a start runs this check.
	await checkSyncRestore();
});
const made: string[] = [];
afterAll(() => clearVault(made));

/** A vault row as a restore leaves it: written with the stamping trigger off, a txid above the counter. */
async function plant(userId: string) {
	const bytes = Buffer.from(seal(contextOf(userId, "restored", 0)));
	await adminDb.$transaction(async (tx) => {
		await tx.$executeRaw`ALTER TABLE "vault_record" DISABLE TRIGGER vault_record_stamp`;
		await tx.$executeRaw`
			INSERT INTO "vault_record" ("userId", "id", "collectionId", "entity", "version", "ciphertext", "txid", "seq")
			VALUES (${userId}, 'restored', 'col1', 40, 1, ${bytes}::bytea,
			        ((pg_snapshot_xmax(pg_current_snapshot())::text::numeric + 1000000)::text)::xid8, 1)`;
		await tx.$executeRaw`ALTER TABLE "vault_record" ENABLE TRIGGER vault_record_stamp`;
	});
	return bytes;
}

const reason = async () =>
	(
		await adminDb.$queryRaw<{ reason: string | null }[]>`
			SELECT sync_restore_reason() AS "reason"`
	)[0]?.reason;

describe("sync_reset() and vault rows from another cluster", () => {
	it("makes a row whose txid is above the counter visible again, under a new epoch", async () => {
		const { user, db } = await createTestUser();
		made.push(user.id);
		// Keyed, so the feed's key set checks pass and the epoch check is what
		// refuses the old cursor below.
		await addKeySet(user.id);
		const bytes = await plant(user.id);
		const page = () =>
			userTransaction(db, user.id, (tx) =>
				readVaultChanges(tx, user.id, undefined, { limit: 10 }),
			);
		const epochOf = (cursor: string) =>
			(
				JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as {
					e: string;
				}
			).e;

		// Hidden: its txid is above every snapshot's cut.
		const before = await page();
		expect(before.records).toEqual([]);

		await adminDb.$queryRaw`SELECT sync_reset()`;

		const after = await until(page, (p) => p.records.length === 1);
		expect(after.records.map((r) => `${r.id}:${r.version}`)).toEqual([
			"restored:1",
		]);
		// The record is what was stored: the restamp changed no byte of it.
		expect(Buffer.from(after.records[0]?.ciphertext ?? []).equals(bytes)).toBe(
			true,
		);
		expect(epochOf(after.cursor)).not.toBe(epochOf(before.cursor));
		// A cursor from before the reset is refused: the device pulls again.
		await expect(
			userTransaction(db, user.id, (tx) =>
				readVaultChanges(tx, user.id, before.cursor, { limit: 10 }),
			),
		).rejects.toBeInstanceOf(SyncResetRequiredError);
	}, 60_000);
});

describe("a reset never hangs behind a vault writer", () => {
	it("gives up after its wait when an open transaction holds a vault row, and changes nothing", async () => {
		const { user } = await createTestUser();
		made.push(user.id);
		const holder = new Client({ connectionString: process.env.DATABASE_URL });
		await holder.connect();
		try {
			await holder.query("BEGIN");
			await holder.query(
				`INSERT INTO "vault_record" ("userId", "id", "collectionId", "entity", "version", "ciphertext")
				 VALUES ($1, 'held', 'col1', 40, 1, $2)`,
				[user.id, Buffer.from(seal(contextOf(user.id, "held", 0)))],
			);
			const epochNow = async () =>
				(
					await adminDb.$queryRaw<
						{ epoch: string }[]
					>`SELECT "epoch" FROM "sync_state"`
				)[0]?.epoch;
			const before = await epochNow();
			const started = Date.now();
			await expect(
				adminDb.$queryRaw`SELECT sync_reset('300ms')`,
			).rejects.toThrow(/lock timeout|55P03/);
			expect(Date.now() - started).toBeLessThan(10_000);
			expect(await epochNow()).toBe(before);
		} finally {
			await holder.query("ROLLBACK");
			await holder.end();
		}
	}, 30_000);
});

describe("the start's restore check", () => {
	it("sees a restore that left only a vault row above the counter, and the reset makes the row visible", async () => {
		const { user, db } = await createTestUser();
		made.push(user.id);
		expect(await reason()).toBeNull();
		const bytes = await plant(user.id);
		// No sync_change row is involved: the vault row alone is the evidence.
		expect(await reason()).toBe("vault_txid");
		const page = () =>
			userTransaction(db, user.id, (tx) =>
				readVaultChanges(tx, user.id, undefined, { limit: 10 }),
			);
		expect((await page()).records).toEqual([]);

		const result = await checkSyncRestore();
		expect(result).toMatchObject({ restored: true, reason: "vault_txid" });
		const after = await until(page, (p) => p.records.length === 1);
		expect(Buffer.from(after.records[0]?.ciphertext ?? []).equals(bytes)).toBe(
			true,
		);
		// Restamped, so the next start finds nothing.
		expect(await reason()).toBeNull();
	}, 60_000);
});

describe("the rollback snippet", () => {
	const restamps = async (client: import("pg").Client) => {
		const { rows } = await client.query(
			`SELECT position('vault_record' in prosrc) > 0 AS "restamps",
			        (SELECT position('vault_record' in prosrc) > 0 FROM pg_proc WHERE proname = 'sync_restore_reason') AS "checks",
			        (SELECT count(*)::int FROM _prisma_migrations WHERE migration_name = '${NAME}') AS "record"
			 FROM pg_proc WHERE proname = 'sync_reset'`,
		);
		return rows;
	};

	it("puts the older sync_reset back, twice, and the migration restores the new one, twice", async () => {
		const snippet = read(`prisma/rollback/${NAME}.sql`);
		const migration = read(`prisma/migrations/${NAME}/migration.sql`);
		await inRolledBackTransaction(async (client) => {
			expect(await restamps(client)).toEqual([
				{ restamps: true, checks: true, record: 1 },
			]);
			await client.query(snippet);
			await client.query(snippet);
			expect(await restamps(client)).toEqual([
				{ restamps: false, checks: false, record: 0 },
			]);
			await client.query(migration);
			await client.query(migration);
			expect(await restamps(client)).toEqual([
				{ restamps: true, checks: true, record: 0 },
			]);
		});
	}, 60_000);
});
