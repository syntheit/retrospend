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
import { doubtSuite } from "../../../packages/device-sync/test/suites/doubt";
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
				// The feed holds a write back while any transaction on the server
				// is open, and other test runs keep some open.
				if (!held) await openTransactionsEnded();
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
doubtSuite(world);
ratesSuite(world);
restoreSuite(world);
uploadSuite(world);
withheldSuite(world);
openersSuite(world);
randomSuite(world, 12);
