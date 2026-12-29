/** The real vault routes as the backend of packages/device-sync's suites. */
import type {
	VaultChangesDto,
	VaultWritesDto,
} from "@retrospend/api-contract/vault";
import {
	accountWithKeys,
	call,
	mobileHeaders,
} from "~/server/api/v1/vault/__tests__/vault-route-support";
import {
	KEY_AT,
	NONCE_AT,
} from "../../../packages/device-sync/test/memory-vault";
import type { Backend } from "../../../packages/device-sync/test/world";
import { adminDb, openTransactionsEnded, waitForOthers } from "../pg-harness";

/**
 * Waits until the feed gives everything this account has. It holds a record
 * back while a transaction older than its write is open anywhere on the server,
 * and other runs keep some open for seconds, on a busy machine for a minute. Asked about this account's own
 * records, a pull only waits after a write; asked about every open transaction
 * (openTransactionsEnded), each pull waited for whatever other runs had begun
 * by then, and the first test, which also pays for the first request, ran out
 * of time.
 */
async function feedCaughtUp(userId: string): Promise<void> {
	await waitForOthers(async () => {
		const [row] = await adminDb.$queryRaw<{ held: number }[]>`
			SELECT count(*)::int AS held FROM "vault_record"
			WHERE "userId" = ${userId}
			  AND "txid" >= pg_snapshot_xmin(pg_current_snapshot())`;
		return row?.held === 0;
	});
}

let address = 0;

export async function routes(): Promise<Backend> {
	const userId = await accountWithKeys();
	const headers = await mobileHeaders(userId, (address++ % 250) + 1);
	async function send<T>(
		path: string,
		body?: unknown,
		method = body ? "POST" : "GET",
	): Promise<T> {
		const res = await call(path, {
			method,
			headers,
			body,
			idempotent: method !== "GET",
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
			empty: () => send("/vault", undefined, "DELETE"),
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
		async damage(id, { key, nonce, raised } = {}) {
			await adminDb.$executeRaw`
				UPDATE "vault_record" SET "version" = "version" + ${raised ? 1 : 0},
					"ciphertext" = set_byte("ciphertext", n, 255 - get_byte("ciphertext", n))
				FROM (SELECT CASE WHEN ${key ?? false} THEN ${KEY_AT}::int
					WHEN ${nonce ?? false} THEN ${NONCE_AT}::int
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
