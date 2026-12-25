/**
 * PR0 of docs/roadmap/slice-k9-core.md: the vault feed as it is today, on real
 * Postgres, pinned so K9-core PR1 (the key set in the cursor) and the puller
 * (PR3) cannot change it unnoticed. These are characterization tests: they
 * assert what the server does now, including things nobody designed (a feed
 * with no key check, a reset that leaves no trace in the feed). When one fails
 * after a K9-core PR, the PR changed a pinned rule: decide it on purpose and
 * update the test and the plan.
 *
 * What the existing vault tests already pin is not repeated: vault.pg.test.ts
 * (versions, replays, commit order, 410 for another epoch and a txid not
 * reached, byte caps), vault-keyset.pg.test.ts (a batch needs a key set, a
 * reset while OFF removes rows) and vault-routes.pg.test.ts (the wire, 400 for
 * another feed's cursor). This file adds what the plan's "Today" says and no
 * test held: the latest state only across several versions, the cursor's exact
 * shape, one error for every cause of a 410, an account with no keys, a reset
 * while protected through the real reset, and what a reset leaves in the feed
 * (no tombstones, the epoch kept, an old cursor still accepted).
 *
 * K9-core PR1 (the key set in the cursor) changed some of these on purpose;
 * each such test says so. A cursor now carries `c`, the key set's createdAt,
 * and answers 410 for another key set and for any cursor while the account has
 * no key set.
 *
 * The database's own clock is not frozen (CURRENT_TIMESTAMP stamps a
 * tombstone), so a time is asserted as a time, never as a value. No money is
 * read: the records are sealed fixtures.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { UNUSABLE } from "~/server/services/auth/credential";
import { userTransaction } from "~/server/db-tx";
import { resetPasswordHash } from "~/server/services/account-security.service";
import {
	encodeCursor,
	InvalidCursorError,
} from "~/server/services/api-v1/cursor";
import {
	ProtectedPasswordError,
	settleKeysForReset,
} from "~/server/services/protection-keys/password-writes";
import { SyncResetRequiredError } from "~/server/services/sync/changes";
import { until } from "~/server/services/sync/sync-test-support";
import { adminDb, createTestUser } from "~/test/pg-harness";
import { endsWithProtectionOff } from "~/test/protected-accounts";
import { readVaultChanges } from "./vault.service";
import { pullVaultChanges, writeVaultRecords } from "./vault-api.service";
import { vaultRowsOf, wrapFixtureKey } from "./vault-db-support";
import {
	SECOND_KEY,
	SECOND_KEY_ID_HEX,
	type Sealer,
	sealer,
	writeOf,
} from "./vault-test-support";

endsWithProtectionOff();

let seal: Sealer;
const users: string[] = [];
beforeAll(async () => {
	seal = await sealer();
});
afterAll(async () => {
	await adminDb.$executeRaw`DELETE FROM "vault_record" WHERE "userId" = ANY(${users})`;
	await adminDb.protectionKeyWrap.deleteMany({
		where: { userId: { in: users } },
	});
	await adminDb.protectionKeySet.deleteMany({
		where: { userId: { in: users } },
	});
});

const MAX_SEQ = (2n ** 63n - 1n).toString();

/** A user with a key set and the fixtures' collection key, as turning protection on leaves one; `none` leaves no key set. */
async function account(state: "none" | "OFF" | "ON") {
	const { user, db } = await createTestUser();
	users.push(user.id);
	if (state !== "none") {
		await adminDb.protectionKeySet.create({
			data: {
				userId: user.id,
				kdfSalt: randomBytes(16),
				kdfMemoryKiB: 65536,
				kdfPasses: 3,
				publicKey: randomBytes(32),
			},
		});
		await adminDb.protectionKeyWrap.create({
			data: {
				userId: user.id,
				role: "ak-password",
				targetId: user.id,
				wrapped: Buffer.alloc(74, 1),
			},
		});
		await wrapFixtureKey(user.id);
	}
	if (state === "ON")
		await adminDb.user.update({
			where: { id: user.id },
			data: { protectionState: "ON" },
		});
	const id = user.id;
	/** The wire form of a write of `rid` at `base`, with its sealed bytes. */
	const wire = (
		rid: string,
		base: number,
		over?: Parameters<typeof writeOf>[4],
	) => {
		const w = writeOf(seal, id, rid, base, over);
		return {
			...w,
			ciphertext:
				w.ciphertext === null
					? null
					: Buffer.from(w.ciphertext).toString("base64url"),
		};
	};
	const write = (...writes: ReturnType<typeof wire>[]) =>
		writeVaultRecords(db, id, writes);
	const pull = (cursor?: string, limit = 1000) =>
		pullVaultChanges(db, id, { ...(cursor ? { cursor } : {}), limit });
	/** The first page from `cursor` holding at least `count` records. */
	const pullUntil = (count: number, cursor?: string, limit = 1000) =>
		until(
			() => pull(cursor, limit),
			(p) => p.records.length >= count,
		);
	return { id, db, wire, write, pull, pullUntil };
}

const decode = (cursor: string) =>
	JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as Record<
		string,
		unknown
	>;
const epochNow = async () =>
	(
		await adminDb.$queryRaw<{ epoch: string }[]>`
			SELECT "epoch" FROM "sync_state" WHERE "id" = 1`
	)[0]?.epoch;
/** The key set's createdAt as the cursor carries it (microseconds), read as the owner; null with no key set. */
const keySetMicros = async (userId: string) =>
	(
		await adminDb.$queryRaw<{ c: string }[]>`
			SELECT (extract(epoch FROM "createdAt") * 1000000)::bigint::text AS "c"
			FROM "protection_key_set" WHERE "userId" = ${userId}`
	)[0]?.c ?? null;
const hex = (b64url: string | null) =>
	b64url === null ? null : Buffer.from(b64url, "base64url").toString("hex");

/** A later key generation, as turning protection on again leaves it. */
async function enableAgain(userId: string) {
	await adminDb.protectionKeySet.create({
		data: {
			userId,
			kdfSalt: randomBytes(16),
			kdfMemoryKiB: 65536,
			kdfPasses: 3,
			publicKey: randomBytes(32),
		},
	});
	await wrapFixtureKey(userId, SECOND_KEY_ID_HEX);
}

describe("the feed answers each record's latest state only", () => {
	// Mutations that fail this: appending a row per version instead of
	// updating in place (vault.service.ts writeOne), or keeping the bytes in
	// the tombstone UPDATE (:70-72, `"ciphertext" = ${bytes}`).
	it("a record written three times is one record at version 3 with the bytes sealed for version 3, and a deleted one is a tombstone with no bytes", async () => {
		const a = await account("OFF");
		const v1 = a.wire("kept", 0);
		const v2 = a.wire("kept", 1, { record: { n: 2 } });
		const v3 = a.wire("kept", 2, { record: { n: 3 } });
		await a.write(v1);
		await a.write(v2);
		await a.write(v3);
		await a.write(a.wire("gone", 0));
		const dead = a.wire("gone", 1, { tombstone: true });
		await a.write(dead);

		const page = await a.pullUntil(2);
		expect(page.records.map((r) => `${r.id}:${r.version}`).sort()).toEqual([
			"gone:2",
			"kept:3",
		]);
		const kept = page.records.find((r) => r.id === "kept");
		// The bytes are the version 3 write's, and not the first or second.
		expect(hex(kept?.ciphertext ?? null)).toBe(hex(v3.ciphertext));
		expect(hex(kept?.ciphertext ?? null)).not.toBe(hex(v1.ciphertext));
		expect(hex(kept?.ciphertext ?? null)).not.toBe(hex(v2.ciphertext));
		expect(kept?.deletedAt).toBeNull();
		const gone = page.records.find((r) => r.id === "gone");
		expect(gone?.ciphertext).toBeNull();
		expect(gone?.deletedAt).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);
		// The table holds two rows, not five: no history is kept anywhere.
		const rows = await vaultRowsOf(a.id);
		expect(rows.map((r) => `${r.id}:${r.version}`).sort()).toEqual([
			"gone:2",
			"kept:3",
		]);
		expect(rows.find((r) => r.id === "gone")?.size).toBeNull();
	});
});

describe("the cursor's shape", () => {
	// Mutations: dropping `k` or `c` from the encodeCursor call, or `e` from
	// the CTE's epoch, or making a mid-page cursor the cut instead of the last
	// row's stamp. PR1 added `c` (the key set's createdAt) to the shape.
	it("is the sync cursor plus k: vault and c: the key set's createdAt, with the server's epoch, and a page's own last stamp when more remain", async () => {
		const a = await account("OFF");
		await a.write(a.wire("r1", 0));
		await a.write(a.wire("r2", 0));
		const rows = await until(
			() => vaultRowsOf(a.id),
			(r) => r.length === 2,
		);
		const first = await until(
			() => a.pull(undefined, 1),
			(p) => p.records.length === 1 && p.hasMore,
		);
		const cursor = decode(first.cursor);
		expect(Object.keys(cursor).sort()).toEqual(["c", "e", "k", "s", "t"]);
		expect(cursor.k).toBe("vault");
		expect(cursor.e).toBe(await epochNow());
		expect(cursor.c).toMatch(/^\d+$/);
		expect(cursor.c).toBe(await keySetMicros(a.id));
		// Mid-page: the position is the last returned row's own (txid, seq).
		expect(first.records.map((r) => r.id)).toEqual(["r1"]);
		expect(cursor.t).toBe(rows[0]?.txid);
		expect(cursor.s).toBe(rows[0]?.seq);

		// Caught up: the position is the cut, with the largest seq.
		const last = await a.pullUntil(1, first.cursor);
		expect(last.records.map((r) => r.id)).toEqual(["r2"]);
		expect(last.hasMore).toBe(false);
		const done = decode(last.cursor);
		expect(Object.keys(done).sort()).toEqual(["c", "e", "k", "s", "t"]);
		expect(done.c).toBe(cursor.c);
		expect(done.s).toBe(MAX_SEQ);
		expect(done.t).toMatch(/^\d+$/);
		// The cut is at or past the last row's txid: nothing below it is missing.
		expect(BigInt(done.t as string)).toBeGreaterThanOrEqual(
			BigInt(rows[1]?.txid as string),
		);
	});

	it("an account with keys and nothing else gets a cursor of the same shape, and the same cursor is accepted again", async () => {
		const a = await account("OFF");
		const page = await a.pull();
		expect(page.records).toEqual([]);
		expect(Object.keys(decode(page.cursor)).sort()).toEqual([
			"c",
			"e",
			"k",
			"s",
			"t",
		]);
		expect(decode(page.cursor).c).toBe(await keySetMicros(a.id));
		expect((await a.pull(page.cursor)).records).toEqual([]);
	});
});

describe("a 410 has one answer for every cause", () => {
	// Mutation: giving the two causes different errors (:238-243) fails the
	// equality of message and name; deleting the epoch compare fails the first.
	it("answers another epoch and a txid not reached with the same error", async () => {
		const a = await account("OFF");
		const real = decode((await a.pull()).cursor) as {
			e: string;
			t: string;
			s: string;
		};
		const cause = async (cursor: string) => {
			try {
				await a.pull(cursor);
				return null;
			} catch (error) {
				return error;
			}
		};
		const wrongEpoch = await cause(
			encodeCursor({ ...real, e: `${real.e}-restored` }),
		);
		const notReached = await cause(
			encodeCursor({ ...real, t: (2n ** 62n).toString() }),
		);
		expect(wrongEpoch).toBeInstanceOf(SyncResetRequiredError);
		expect(notReached).toBeInstanceOf(SyncResetRequiredError);
		expect((wrongEpoch as Error).message).toBe((notReached as Error).message);
		expect((wrongEpoch as Error).name).toBe((notReached as Error).name);
	});
});

describe("an account without keys", () => {
	// Mutation: removing the empty-page path breaks the first half; the join
	// form of the key set read ("sync_state has no row", a 500) breaks it too.
	// PR1 changed the second half on purpose: the cursor of a keyless page
	// carries c: null and answers 410, as does any cursor with no key set.
	it("reads an empty page with a cursor that has no key set (c: null), and pulling with it answers 410, never an error", async () => {
		const a = await account("none");
		const page = await a.pull();
		expect(page).toMatchObject({ records: [], hasMore: false });
		expect(decode(page.cursor).e).toBe(await epochNow());
		expect(decode(page.cursor).c).toBeNull();
		await expect(a.pull(page.cursor)).rejects.toBeInstanceOf(
			SyncResetRequiredError,
		);
		// A second keyless pull from the start is the same empty page.
		expect(await a.pull()).toMatchObject({ records: [], hasMore: false });
	});

	// Mutation: deleting `if (after && state.keySet === null)` makes the first
	// cursor pass (c null equals null), so only this guard catches it.
	it("answers 410 to a cursor cut with no key set (c: null) even though it names no other key set", async () => {
		const a = await account("none");
		const real = decode((await a.pull()).cursor) as {
			e: string;
			t: string;
			s: string;
		};
		await expect(
			a.pull(encodeCursor({ k: "vault", ...real, c: null })),
		).rejects.toBeInstanceOf(SyncResetRequiredError);
	});

	it("answers 410 to a cursor from a key set the account no longer has", async () => {
		const a = await account("OFF");
		const keyed = await a.pull();
		await adminDb.protectionKeySet.deleteMany({ where: { userId: a.id } });
		await expect(a.pull(keyed.cursor)).rejects.toBeInstanceOf(
			SyncResetRequiredError,
		);
	});

	it("is empty because it has no rows, not because it has no keys: a row of such an account is served", async () => {
		const a = await account("none");
		const w = a.wire("orphan", 0);
		// Written as the owner: the route refuses this batch with no key set.
		await adminDb.$executeRaw`
			INSERT INTO "vault_record" ("userId", "id", "collectionId", "entity", "version", "ciphertext")
			VALUES (${a.id}, ${w.id}, ${w.collectionId}, ${w.entity}, 1, ${Buffer.from(w.ciphertext as string, "base64url")}::bytea)`;
		const page = await a.pullUntil(1);
		expect(page.records.map((r) => r.id)).toEqual(["orphan"]);
	});
});

describe("a reset while protected", () => {
	// Mutation: deleting `if (isProtected(state.protectionState)) throw`
	// (password-writes.ts:202) lets the reset remove the keys and the rows.
	it("P05: is refused by the real reset: the hash, the keys, the rows and the epoch are as they were", async () => {
		const a = await account("ON");
		await adminDb.account.create({
			data: {
				id: randomUUID(),
				accountId: a.id,
				providerId: "credential",
				userId: a.id,
				password: "old-hash",
			},
		});
		await a.write(a.wire("keep", 0));
		const epoch = await epochNow();
		await expect(
			resetPasswordHash({
				userId: a.id,
				hashed: UNUSABLE,
				by: { kind: "email" },
				whenNoCredential: "continue",
			}),
		).rejects.toBeInstanceOf(ProtectedPasswordError);
		const account_ = await adminDb.account.findFirstOrThrow({
			where: { userId: a.id, providerId: "credential" },
		});
		expect(account_.password).toBe("old-hash");
		expect(await vaultRowsOf(a.id)).toHaveLength(1);
		expect(
			await adminDb.protectionKeySet.count({ where: { userId: a.id } }),
		).toBe(1);
		expect(await epochNow()).toBe(epoch);
	});
});

describe("settleKeysForReset while OFF", () => {
	const settle = (userId: string) =>
		adminDb.$transaction((tx) =>
			settleKeysForReset(
				tx,
				userId,
				{ hasKeySet: true, protectionState: "OFF" },
				{ kind: "email" },
			),
		);

	// Mutations: replacing the DELETE FROM "vault_record" with an UPDATE that
	// tombstones the rows (:204-211) fails the empty table; calling sync_reset()
	// there fails the epoch compare. PR1 changed the last lines on purpose:
	// the keys are gone, so the old cursor now answers 410.
	it("deletes the rows without tombstones and keeps the epoch, so the feed shows no tombstone and an old cursor answers 410 (no key set)", async () => {
		const a = await account("OFF");
		await a.write(a.wire("live", 0), a.wire("dead", 0));
		await a.write(a.wire("dead", 1, { tombstone: true }));
		const before = await a.pullUntil(2);
		expect(before.records).toHaveLength(2);
		const epoch = await epochNow();

		expect(await settle(a.id)).toEqual({ keysRemoved: true });

		// No row of any kind is left, tombstones included.
		expect(await vaultRowsOf(a.id)).toEqual([]);
		expect(
			await adminDb.protectionKeySet.count({ where: { userId: a.id } }),
		).toBe(0);
		expect(await epochNow()).toBe(epoch);
		// A device holding the old cursor is told to start over: no key set now.
		await expect(a.pull(before.cursor)).rejects.toBeInstanceOf(
			SyncResetRequiredError,
		);
		// A device pulling from the start sees nothing too, not a tombstone.
		expect((await a.pull()).records).toEqual([]);
	});

	// PR1's decision 3 changed this one on purpose: it used to accept the old
	// cursor and serve the new key's record from it. Mutation: deleting
	// `if (after && after.c !== state.keySet)` makes the old cursor pass.
	it("answers 410 to a cursor from the old key set after turn-on again, and serves the new key's record from the start", async () => {
		const a = await account("OFF");
		await a.write(a.wire("old", 0));
		const before = await a.pullUntil(1);
		await settle(a.id);
		await enableAgain(a.id);
		const fresh = a.wire("new", 0, { key: SECOND_KEY });
		await a.write(fresh);
		// The same position, held by a device of the old key set: refused, so
		// it drops its copy instead of skipping what the new set wrote.
		await expect(a.pull(before.cursor)).rejects.toBeInstanceOf(
			SyncResetRequiredError,
		);
		const page = await a.pullUntil(1);
		expect(page.records.map((r) => r.id)).toEqual(["new"]);
		expect(hex(page.records[0]?.ciphertext ?? null)).toBe(
			hex(fresh.ciphertext),
		);
		expect(decode(page.cursor).c).toBe(await keySetMicros(a.id));
		expect(decode(page.cursor).c).not.toBe(decode(before.cursor).c);
		// The new key set's own cursor is accepted.
		await expect(a.pull(page.cursor)).resolves.toMatchObject({ records: [] });
	});
});

describe("a cursor without a key set field", () => {
	// Mutation: making `c` optional in vaultCursorSchema accepts it.
	it("fails the strict schema as a bad cursor, never read from the start", async () => {
		const a = await account("OFF");
		const real = decode((await a.pull()).cursor) as {
			e: string;
			t: string;
			s: string;
		};
		await expect(
			a.pull(encodeCursor({ k: "vault", e: real.e, t: real.t, s: real.s })),
		).rejects.toBeInstanceOf(InvalidCursorError);
		await expect(
			a.pull(encodeCursor({ k: "vault", ...real, c: "not digits" })),
		).rejects.toBeInstanceOf(InvalidCursorError);
	});
});

describe("the key set is read in the feed's one statement", () => {
	// The race this closes: a reset and turn-on again between a separate key
	// set read and the rows read would pair the new key set with the old
	// rows. A single statement has one snapshot, so it cannot happen, and a
	// test cannot interleave inside one statement; it pins the shape instead.
	// Mutation: reading the key set in a second query, or through a model
	// call, throws or adds to `reads`.
	it("issues exactly one statement for the epoch, the key set, the cut and the rows", async () => {
		const a = await account("OFF");
		await a.write(a.wire("r", 0));
		await a.pullUntil(1);
		// Every property the feed reads off the transaction is recorded, and
		// anything but the one $queryRaw throws: a model call such as
		// tx.protectionKeySet.findUnique(), or a second raw statement, would
		// read the key set outside the rows' snapshot (READ COMMITTED).
		const reads: string[] = [];
		const calls: string[] = [];
		await userTransaction(a.db, a.id, async (tx) => {
			const counted = new Proxy(tx, {
				get(target, prop, receiver) {
					reads.push(String(prop));
					if (prop !== "$queryRaw")
						throw new Error(`the feed touched tx.${String(prop)}`);
					const value = Reflect.get(target, prop, receiver);
					return (...args: unknown[]) => {
						calls.push(String(prop));
						return (value as (...a: unknown[]) => unknown).apply(target, args);
					};
				},
			});
			const page = await readVaultChanges(counted, a.id, undefined, {
				limit: 10,
			});
			expect(page.records.map((r) => r.id)).toEqual(["r"]);
			expect(decode(page.cursor).c).toBe(await keySetMicros(a.id));
		});
		expect(reads).toEqual(["$queryRaw"]);
		expect(calls).toEqual(["$queryRaw"]);
	});

	// Mutation: an inner join on the key set drops the row and throws.
	it("a keyless account with rows and a keyed account with none both read without an error", async () => {
		const keyless = await account("none");
		const keyed = await account("OFF");
		await expect(keyless.pull()).resolves.toMatchObject({ records: [] });
		await expect(keyed.pull()).resolves.toMatchObject({ records: [] });
	});
});
