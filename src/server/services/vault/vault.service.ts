/**
 * The sealed record store (E2EE F7a, docs/roadmap/e2ee-f7a.md): a protected
 * account's records, stored and returned but never opened. The server holds
 * the bytes a client sealed and the plain facts around them (id, collection,
 * entity number, version, write times) and never logs either. Both functions
 * run in the caller's transaction (userTransaction), so row-level security
 * applies. A batch is all or nothing on its own (a savepoint), so a caller
 * that catches the error and commits keeps none of it.
 *
 * Order is the device sync feed's (sync/changes.ts): the vault_record_stamp
 * trigger sets (txid, seq) on every write, and a reader only sees rows whose
 * txid is below the oldest open transaction, so a write that commits late is
 * never behind a cursor a client holds. A rewritten record moves to the end
 * and comes again at its new version.
 */
import * as z from "zod";
import { Prisma } from "~prisma";
import { decodeCursor, encodeCursor } from "../api-v1/cursor";
import { SyncResetRequiredError, syncCursorSchema } from "../sync/changes";
import { VaultError } from "./errors";
import { requireRoom } from "./room";
import { type VaultWrite, validateVaultWrites } from "./validate";

export { VaultError } from "./errors";
export type { VaultWrite } from "./validate";

/**
 * The sync feed's cursor plus a kind, so a cursor of one feed is refused by
 * the other (syncCursorSchema is strict, this one needs `k`) instead of
 * skipping rows, plus `c`: the createdAt of the key set the cursor was cut
 * under, in microseconds since the epoch as digits, or null when the account
 * had no key set. A reset while protection is OFF and a turn-on again make a
 * new key set whose records carry other keys; a cursor from the old one must
 * not skip them, so it answers 410 (the server's epoch does not change on a
 * reset). Nothing wrote a vault cursor before K9 and no client holds one, so
 * there is no kind-less or `c`-less form to keep working: such a cursor fails
 * this strict schema as a bad cursor (400).
 */
const vaultCursorSchema = z.strictObject({
	...syncCursorSchema.shape,
	k: z.literal("vault"),
	c: z
		.string()
		.regex(/^\d{1,20}$/)
		.nullable(),
});

const MAX_SEQ = (2n ** 63n - 1n).toString();
/** A page stops after about this much ciphertext (always at least one row). */
export const MAX_PAGE_BYTES = 4 * 1024 * 1024;
export const MAX_PAGE_ROWS = 1000;

/** A copy that is a plain Uint8Array, whether the driver hands back a Buffer or not. */
const plain = (bytes: Uint8Array): Uint8Array<ArrayBuffer> =>
	Uint8Array.from(bytes);

/** How a write stands against the row that is stored now. */
type Standing = "new" | "next" | "replay" | "moved" | "conflict";

/** The batch as the arrays a statement reads: one row per write. */
const rowsOf = (writes: readonly VaultWrite[]) => Prisma.sql`
	unnest(${writes.map((w) => w.id)}::text[],
	       ${writes.map((w) => w.collectionId)}::text[],
	       ${writes.map((w) => w.entity)}::int[],
	       ${writes.map((w) => w.baseVersion)}::int[])
	WITH ORDINALITY AS w("id", "collectionId", "entity", "base", "n")`;

/**
 * The ciphertexts of the batch as one value and where each lies in it (1-based,
 * length null for a tombstone): 24 MiB as bytes, not as text in an array.
 */
function packed(writes: readonly VaultWrite[]) {
	const at: number[] = [];
	const length: (number | null)[] = [];
	let end = 0;
	for (const { ciphertext } of writes) {
		at.push(end + 1);
		length.push(ciphertext?.length ?? null);
		end += ciphertext?.length ?? 0;
	}
	const all = Buffer.concat(writes.map((w) => w.ciphertext ?? Buffer.alloc(0)));
	return Prisma.sql`
		(SELECT "n", substring(${all}::bytea FROM "at" FOR "length") AS "ciphertext"
		 FROM unnest(${at}::int[], ${length}::int[]) WITH ORDINALITY AS p("at", "length", "n"))`;
}

/**
 * How each write stands, with the rows that exist locked in id order, so two
 * batches over the same records wait for each other instead of deadlocking.
 * `replay` is a row that is exactly what the write would have made (a batch
 * whose answer was lost, sent again); `moved` a record that lives under another
 * collection or entity (a record never moves: tombstone it and use a new id).
 * The bytes are compared in the database, never read back.
 */
async function standings(
	tx: Prisma.TransactionClient,
	userId: string,
	writes: readonly VaultWrite[],
): Promise<Standing[]> {
	const rows = await tx.$queryRaw<
		{ n: bigint; version: number; here: boolean }[]
	>`
		SELECT w."n", v."version",
		       (v."collectionId" = w."collectionId" AND v."entity" = w."entity") AS "here"
		FROM "vault_record" v JOIN ${rowsOf(writes)} ON v."id" = w."id"
		WHERE v."userId" = ${userId}
		ORDER BY v."id" FOR UPDATE OF v`;
	const out: Standing[] = writes.map((w) =>
		w.baseVersion === 0 ? "new" : "conflict",
	);
	const maybeReplay: number[] = [];
	for (const { n, version, here } of rows) {
		const i = Number(n) - 1;
		const base = writes[i]?.baseVersion;
		out[i] = !here ? "moved" : version === base ? "next" : "conflict";
		if (here && base !== undefined && version === base + 1) maybeReplay.push(i);
	}
	if (maybeReplay.length === 0) return out;
	const again = maybeReplay.map((i) => writes[i] as VaultWrite);
	const same = await tx.$queryRaw<{ n: bigint }[]>`
		SELECT w."n" FROM ${rowsOf(again)}
		JOIN ${packed(again)} b ON b."n" = w."n"
		JOIN "vault_record" v ON v."userId" = ${userId} AND v."id" = w."id"
		WHERE v."ciphertext" IS NOT DISTINCT FROM b."ciphertext"`;
	for (const { n } of same)
		out[maybeReplay[Number(n) - 1] as number] = "replay";
	return out;
}

/**
 * Applies a batch, all or nothing. A write names the version it read
 * (`baseVersion`, 0 creates) and becomes `baseVersion + 1`, the version its
 * client sealed it for (the AAD binds it). A write whose base is stale, or
 * whose id is already taken, is a `conflict`; every conflicting id is listed
 * in one error. A write already applied (same version, same bytes) returns its
 * result again instead of conflicting, so a retried batch is safe. A batch that
 * would take the account past what it may hold in all is `full`. A fixed
 * number of statements, whatever the batch holds. Returns `{ id, version }`
 * per write, in the order given.
 */
export async function applyVaultWrites(
	tx: Prisma.TransactionClient,
	userId: string,
	writes: readonly VaultWrite[],
): Promise<{ id: string; version: number }[]> {
	validateVaultWrites(writes);
	const refuse = (at: Standing[], of: readonly VaultWrite[]) => {
		if (at.includes("moved")) throw new VaultError("invalid_input");
		const ids = of.filter((_, i) => at[i] === "conflict").map((w) => w.id);
		if (ids.length > 0) throw new VaultError("conflict", ids);
	};
	const now = await standings(tx, userId, writes);
	refuse(now, writes);
	const due = writes.filter((_, i) => now[i] !== "replay");
	if (due.length > 0) {
		await requireRoom(tx, userId, due);
		// All or nothing without relying on the caller: one that catches the
		// error inside its own transaction and commits must not keep the writes
		// beside a conflict.
		await tx.$executeRaw`SAVEPOINT vault_writes`;
		try {
			// Only the version the batch read is replaced. An id another batch took
			// since the rows were locked is left alone and missing from the answer,
			// where a unique violation would abort the transaction.
			const stored = await tx.$queryRaw<{ id: string }[]>`
				INSERT INTO "vault_record" ("userId", "id", "collectionId", "entity", "version", "ciphertext", "deletedAt")
				SELECT ${userId}, w."id", w."collectionId", w."entity", w."base" + 1, b."ciphertext",
				       CASE WHEN b."ciphertext" IS NULL THEN CURRENT_TIMESTAMP END
				FROM ${rowsOf(due)} JOIN ${packed(due)} b ON b."n" = w."n"
				ORDER BY w."id"
				ON CONFLICT ("userId", "id") DO UPDATE
				SET "ciphertext" = excluded."ciphertext", "version" = excluded."version", "deletedAt" = excluded."deletedAt"
				WHERE "vault_record"."version" = excluded."version" - 1
				RETURNING "id"`;
			if (stored.length < due.length) {
				const done = new Set(stored.map((r) => r.id));
				const taken = due.filter((w) => !done.has(w.id));
				const found = await standings(tx, userId, taken);
				refuse(
					found.map((s) => (s === "replay" || s === "moved" ? s : "conflict")),
					taken,
				);
			}
		} catch (error) {
			await tx.$executeRaw`ROLLBACK TO SAVEPOINT vault_writes`;
			throw error;
		}
		await tx.$executeRaw`RELEASE SAVEPOINT vault_writes`;
	}
	return writes.map((w) => ({ id: w.id, version: w.baseVersion + 1 }));
}

export type VaultRecord = {
	id: string;
	collectionId: string;
	entity: number;
	version: number;
	/** Null for a tombstone. */
	ciphertext: Uint8Array | null;
	deletedAt: Date | null;
};

export type VaultPage = {
	records: VaultRecord[];
	/** Pass it back as `cursor`. At the last page it is the cut, so a caught-up client is not sent to the start. */
	cursor: string;
	hasMore: boolean;
};

type PageRow = {
	epoch: string;
	/** The key set's createdAt as microseconds text; null with no key set. */
	keySet: string | null;
	xmin: string;
	xmax: string;
	id: string | null;
	collectionId: string | null;
	entity: number | null;
	version: number | null;
	deletedAt: Date | null;
	txid: string | null;
	seq: string | null;
	included: boolean | null;
	ciphertext: Uint8Array | null;
};

/**
 * One page of records (live and tombstones) after `cursor`, in commit order,
 * under the snapshot's cut. At most `limit` (1 to 1000) rows and about
 * `maxBytes` of ciphertext, always at least one row. Throws InvalidCursorError
 * for a token that is not ours and SyncResetRequiredError for one the store
 * can no longer honor: another epoch (sync_reset, a restore), a txid this
 * cluster has not reached, a key set other than the cursor's, or any cursor
 * while the account has no key set. The caller drops its copy and pulls from
 * the start. With no cursor and no key set the page is empty and its cursor
 * carries `c: null`, so pulling again with it answers 410 until keys exist.
 * One statement, so the epoch, the key set, the cut and the rows are one
 * snapshot (the key set is a scalar subquery, never a join: a join would
 * return no row for an account with no keys), and a row rewritten while
 * paging shows its old version now and its new one on a later page.
 */
export async function readVaultChanges(
	tx: Prisma.TransactionClient,
	userId: string,
	cursor: string | undefined,
	options: { limit: number; maxBytes?: number },
): Promise<VaultPage> {
	const { limit, maxBytes = MAX_PAGE_BYTES } = options;
	if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_ROWS)
		throw new VaultError("invalid_input");
	// The first row is always in because the bytes before it are 0, which is
	// under any positive cap; a cap of zero or less would drop it.
	if (!Number.isInteger(maxBytes) || maxBytes < 1)
		throw new VaultError("invalid_input");
	const after = decodeCursor(cursor, vaultCursorSchema);
	const rows = await tx.$queryRaw<PageRow[]>(Prisma.sql`
		WITH st AS (
			SELECT "epoch", pg_snapshot_xmin(pg_current_snapshot()) AS "xmin",
			       pg_snapshot_xmax(pg_current_snapshot()) AS "xmax",
			       (SELECT (extract(epoch FROM k."createdAt") * 1000000)::bigint::text
			        FROM "protection_key_set" k WHERE k."userId" = ${userId}) AS "keySet"
			FROM "sync_state" WHERE "id" = 1
		), cand AS (
			SELECT v."id", v."collectionId", v."entity", v."version", v."deletedAt", v."txid", v."seq",
			       coalesce(octet_length(v."ciphertext"), 0) AS "size"
			FROM "vault_record" v, st
			WHERE v."userId" = ${userId} AND v."txid" < st."xmin"
			  ${
					after
						? Prisma.sql`AND (v."txid", v."seq") > (${after.t}::xid8, ${after.s}::bigint)`
						: Prisma.empty
				}
			ORDER BY v."txid", v."seq"
			LIMIT ${limit + 1}
		), flagged AS (
			SELECT cand.*,
			       (row_number() OVER w <= ${limit}
			        AND coalesce(sum(cand."size") OVER (w ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) < ${maxBytes}
			       ) AS "included"
			FROM cand
			WINDOW w AS (ORDER BY cand."txid", cand."seq")
		)
		SELECT st."epoch", st."keySet", st."xmin"::text AS "xmin", st."xmax"::text AS "xmax",
		       f."id", f."collectionId", f."entity", f."version", f."deletedAt",
		       f."txid"::text AS "txid", f."seq"::text AS "seq", f."included",
		       CASE WHEN f."included" THEN (
		         SELECT r."ciphertext" FROM "vault_record" r
		         WHERE r."userId" = ${userId} AND r."id" = f."id"
		       ) END AS "ciphertext"
		FROM st LEFT JOIN flagged f ON true
		ORDER BY f."txid", f."seq"`);
	const state = rows[0];
	if (!state) throw new Error("sync_state has no row");
	if (
		after &&
		(after.e !== state.epoch || BigInt(after.t) >= BigInt(state.xmax))
	) {
		throw new SyncResetRequiredError();
	}
	// Two checks, each alone refusing what it names: no key set at all (even
	// a cursor cut with none), and a key set other than the cursor's.
	if (after && state.keySet === null) throw new SyncResetRequiredError();
	if (after && after.c !== state.keySet) throw new SyncResetRequiredError();
	const records: VaultRecord[] = [];
	let last: { t: string; s: string } | undefined;
	let hasMore = false;
	for (const row of rows) {
		if (row.id === null) continue;
		if (!row.included) {
			hasMore = true;
			continue;
		}
		records.push({
			id: row.id,
			collectionId: row.collectionId as string,
			entity: row.entity as number,
			version: row.version as number,
			ciphertext: row.ciphertext === null ? null : plain(row.ciphertext),
			deletedAt: row.deletedAt,
		});
		last = { t: row.txid as string, s: row.seq as string };
	}
	// Caught up: everything below the cut was read and can only move up, so the
	// cut is the position, as the sync feed does.
	const position =
		hasMore && last
			? last
			: { t: (BigInt(state.xmin) - 1n).toString(), s: MAX_SEQ };
	return {
		records,
		cursor: encodeCursor({
			k: "vault",
			e: state.epoch,
			c: state.keySet,
			...position,
		}),
		hasMore,
	};
}
