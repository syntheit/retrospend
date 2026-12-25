/** packages/device-sync over the real vault routes: the suites it also runs in memory. */
import type {
	VaultChangesDto,
	VaultWritesDto,
} from "@retrospend/api-contract/vault";
import { afterAll, vi } from "vitest";
import {
	accountWithKeys,
	call,
	cleanUpVaultTests,
	mobileHeaders,
} from "~/server/api/v1/vault/__tests__/vault-route-support";
import { KEY_AT } from "../../../packages/device-sync/test/memory-vault";
import { doubtSuite } from "../../../packages/device-sync/test/suites/doubt";
import { faultsSuite } from "../../../packages/device-sync/test/suites/faults";
import { givenUpSuite } from "../../../packages/device-sync/test/suites/given-up";
import { openersSuite } from "../../../packages/device-sync/test/suites/openers";
import { periodSuite } from "../../../packages/device-sync/test/suites/period";
import { pullSuite } from "../../../packages/device-sync/test/suites/pull";
import { pushSuite } from "../../../packages/device-sync/test/suites/push";
import { randomSuite } from "../../../packages/device-sync/test/suites/random";
import { ratesSuite } from "../../../packages/device-sync/test/suites/rates";
import { replaySuite } from "../../../packages/device-sync/test/suites/replay";
import { restoreSuite } from "../../../packages/device-sync/test/suites/restore";
import { uploadSuite } from "../../../packages/device-sync/test/suites/upload";
import { withheldSuite } from "../../../packages/device-sync/test/suites/withheld";
import { withoutLostSuite } from "../../../packages/device-sync/test/suites/without-lost";
import {
	type Backend,
	newWorld,
} from "../../../packages/device-sync/test/world";
import { adminDb, openTransactionsEnded } from "../pg-harness";

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));
afterAll(cleanUpVaultTests);

/**
 * Waits until the feed gives everything this account has. It holds a record
 * back while a transaction older than its write is open anywhere on the server,
 * and other runs keep some open for seconds. Asked about this account's own
 * records, a pull only waits after a write; asked about every open transaction
 * (openTransactionsEnded), each pull waited for whatever other runs had begun
 * by then, and the first test, which also pays for the first request, ran out
 * of time.
 */
async function feedCaughtUp(userId: string): Promise<void> {
	const deadline = Date.now() + 20_000;
	for (;;) {
		const [row] = await adminDb.$queryRaw<{ held: number }[]>`
			SELECT count(*)::int AS held FROM "vault_record"
			WHERE "userId" = ${userId}
			  AND "txid" >= pg_snapshot_xmin(pg_current_snapshot())`;
		if (row?.held === 0) return;
		if (Date.now() > deadline) break;
		await new Promise((r) => setTimeout(r, 25));
	}
	const open = await adminDb.$queryRaw`
		SELECT pid, datname, xact_start, state FROM pg_stat_activity
		WHERE backend_xid IS NOT NULL ORDER BY xact_start LIMIT 5`;
	throw new Error(`The feed is held back by ${JSON.stringify(open)}`);
}

let address = 0;

async function routes(): Promise<Backend> {
	const userId = await accountWithKeys();
	const headers = await mobileHeaders(userId, (address++ % 250) + 1);
	async function send<T>(path: string, body?: unknown): Promise<T> {
		const res = await call(path, {
			method: body ? "POST" : "GET",
			headers,
			body,
			idempotent: body !== undefined,
		});
		const answer = (await res.json()) as Record<string, unknown>;
		if (res.ok) return answer as T;
		const { status, code, ...data } = answer;
		throw Object.assign(new Error(String(code)), { status, code, data });
	}
	let held = false;
	const backend: Backend = {
		userId,
		pageSize: 5,
		vault: {
			changes: async ({ cursor }) => {
				if (!held) await feedCaughtUp(userId);
				const from = cursor ? `&cursor=${encodeURIComponent(cursor)}` : "";
				return send<VaultChangesDto>(
					`/vault/changes?limit=${backend.pageSize}${from}`,
				);
			},
			writes: (w: VaultWritesDto) => send("/vault/writes", w),
		},
		async restore(records) {
			await adminDb.$executeRaw`DELETE FROM "vault_record" WHERE "userId" = ${userId}`;
			for (const r of records)
				await adminDb.$executeRaw`
					INSERT INTO "vault_record" ("userId", "id", "collectionId", "entity", "version", "ciphertext")
					VALUES (${userId}, ${r.id}, ${r.collectionId}, ${r.entity}, ${r.version}, ${Buffer.from(r.ciphertext as string, "base64url")}::bytea)`;
			// The feed answers 410 to a cursor cut under another key set; the
			// server-wide epoch a real restore changes is not this test's to touch.
			await adminDb.$executeRaw`
				UPDATE "protection_key_set" SET "createdAt" = "createdAt" + interval '1 second'
				WHERE "userId" = ${userId}`;
		},
		async damage(id, { key, raised } = {}) {
			await adminDb.$executeRaw`
				UPDATE "vault_record" SET "version" = "version" + ${raised ? 1 : 0},
					"ciphertext" = set_byte("ciphertext", n, 255 - get_byte("ciphertext", n))
				FROM (SELECT CASE WHEN ${key ?? false} THEN ${KEY_AT}::int
					ELSE length("ciphertext") - 1 END AS n FROM "vault_record"
					WHERE "userId" = ${userId} AND "id" = ${id}) AS place
				WHERE "userId" = ${userId} AND "id" = ${id}`;
		},
		async hold() {
			await openTransactionsEnded();
			let release: () => void = () => {};
			const gate = new Promise<void>((r) => {
				release = r;
			});
			let done: Promise<unknown> = Promise.resolve();
			await new Promise<void>((opened) => {
				done = adminDb.$transaction(
					async (tx) => {
						// A transaction holds the feed back once it has an id.
						await tx.$queryRaw`SELECT pg_current_xact_id()::text`;
						opened();
						await gate;
					},
					{ timeout: 60_000 },
				);
			});
			held = true;
			return async () => {
				release();
				await done;
				held = false;
			};
		},
		async settle() {
			await adminDb.$executeRaw`DELETE FROM "api_rate_limit"`;
		},
	};
	return backend;
}

const world = async () => newWorld(await routes());
pullSuite(world);
pushSuite(world);
replaySuite(world);
periodSuite(world);
givenUpSuite(world);
doubtSuite(world);
faultsSuite(world);
ratesSuite(world);
restoreSuite(world);
uploadSuite(world);
withheldSuite(world);
withoutLostSuite(world);
openersSuite(world);
randomSuite(world, 12);
