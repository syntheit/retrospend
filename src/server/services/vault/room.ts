/**
 * What an account may hold in its vault in all (api-contract vault/limits.ts):
 * without a total, one account could fill the disk for everybody, thirty full
 * batches a minute.
 */
import {
	VAULT_MAX_BYTES,
	VAULT_MAX_RECORDS,
} from "@retrospend/api-contract/vault";
import { lockName } from "~/server/db.sql";
import type { Prisma } from "~prisma";
import { VaultError } from "./errors";
import type { VaultWrite } from "./validate";

export const VAULT_ROOM = {
	records: VAULT_MAX_RECORDS,
	bytes: VAULT_MAX_BYTES,
};

/**
 * Refuses (`full`) writes that would take the account past a limit. Asked in
 * the transaction that stores them, right before it does: the lock is held to
 * its end, so batches sent at once are counted one after the other. Only what
 * grows is refused, so a full vault still takes a shorter record, and a
 * deletion is one.
 *
 * It counts every record of the account on each upload: 1.5 ms at 4,300
 * records, 15 ms at 100,000 and 70 ms at the limit (octet_length reads a length,
 * not the bytes).
 */
export async function requireRoom(
	tx: Prisma.TransactionClient,
	userId: string,
	writes: readonly VaultWrite[],
	room = VAULT_ROOM,
): Promise<void> {
	await lockName(tx, `vault-room:${userId}`);
	const [held] = await tx.$queryRaw<
		{ rows: number; bytes: number; known: number; replaced: number }[]
	>`
		SELECT count(*)::int AS "rows",
		       coalesce(sum(octet_length(v."ciphertext")), 0)::float8 AS "bytes",
		       count(w."id")::int AS "known",
		       coalesce(sum(octet_length(v."ciphertext")) FILTER (WHERE w."id" IS NOT NULL), 0)::float8 AS "replaced"
		FROM "vault_record" v
		LEFT JOIN unnest(${writes.map((w) => w.id)}::text[]) AS w("id") ON w."id" = v."id"
		WHERE v."userId" = ${userId}`;
	if (!held) throw new Error("A count has no row");
	const length = writes.reduce((n, w) => n + (w.ciphertext?.length ?? 0), 0);
	const isOver = (now: number, added: number, most: number) =>
		added > 0 && now + added > most;
	if (
		isOver(held.rows, writes.length - held.known, room.records) ||
		isOver(held.bytes, length - held.replaced, room.bytes)
	)
		throw new VaultError("full");
}
