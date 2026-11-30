/** Raw reads and cleanup for the vault pg tests, as the owner (the app role is RLS-scoped). */
import { randomBytes } from "node:crypto";
import { adminDb } from "~/test/pg-harness";
import { KEY_ID_HEX } from "./vault-test-support";

/**
 * A collection-key wrap for the key id the fixtures seal under, so a write of
 * the fixtures' records passes the key check. The wrapped bytes are filler:
 * the server never opens a wrap, so only the table's format check (74 bytes,
 * version 1, symmetric) matters.
 */
export async function wrapFixtureKey(userId: string, keyIdHex = KEY_ID_HEX) {
	await adminDb.protectionKeyWrap.create({
		data: {
			userId,
			role: "collection-key",
			targetId: keyIdHex,
			wrapped: Buffer.concat([Buffer.from([1, 1]), Buffer.alloc(72, 1)]),
		},
	});
}

/** Every vault row of a user, as the owner (the app role's view is RLS-scoped). */
export async function vaultRowsOf(userId: string) {
	return adminDb.$queryRaw<
		{
			id: string;
			version: number;
			txid: string;
			seq: string;
			deletedAt: Date | null;
			size: number | null;
		}[]
	>`
		SELECT "id", "version", "txid"::text AS "txid", "seq"::text AS "seq", "deletedAt",
		       octet_length("ciphertext") AS "size"
		FROM "vault_record" WHERE "userId" = ${userId} ORDER BY "txid", "seq"`;
}

/**
 * A key set row for a user, as turning protection on leaves one (the wraps
 * are not needed to read the feed). The feed answers 410 to any cursor while
 * the account has none. `createdAt` is what the cursor carries, so accounts
 * whose cursors must differ pass different times.
 */
export async function addKeySet(userId: string, createdAt?: Date) {
	await adminDb.protectionKeySet.create({
		data: {
			userId,
			kdfSalt: randomBytes(16),
			kdfMemoryKiB: 65536,
			kdfPasses: 3,
			publicKey: randomBytes(32),
			...(createdAt ? { createdAt } : {}),
		},
	});
}

/**
 * Removes the vault rows and key sets of the users a file made, so the
 * rollback tests find the table empty without touching another file's rows.
 */
export async function clearVault(userIds: readonly string[]) {
	await adminDb.$executeRaw`DELETE FROM "vault_record" WHERE "userId" = ANY(${userIds})`;
	await adminDb.protectionKeySet.deleteMany({
		where: { userId: { in: [...userIds] } },
	});
}
