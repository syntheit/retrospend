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
 * The database's own clock is not frozen (CURRENT_TIMESTAMP stamps a
 * tombstone), so a time is asserted as a time, never as a value. No money is
 * read: the records are sealed fixtures.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resetPasswordHash } from "~/server/services/account-security.service";
import { encodeCursor } from "~/server/services/api-v1/cursor";
import {
	ProtectedPasswordError,
	settleKeysForReset,
} from "~/server/services/protection-keys/password-writes";
import { SyncResetRequiredError } from "~/server/services/sync/changes";
import { until } from "~/server/services/sync/sync-test-support";
import { adminDb, createTestUser } from "~/test/pg-harness";
import { pullVaultChanges, writeVaultRecords } from "./vault-api.service";
import { vaultRowsOf, wrapFixtureKey } from "./vault-db-support";
import {
	SECOND_KEY,
	SECOND_KEY_ID_HEX,
	type Sealer,
	sealer,
	writeOf,
} from "./vault-test-support";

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
	// Mutations: dropping `k` from the encodeCursor call (:269), or `e` from
	// the CTE's epoch, or making a mid-page cursor the cut instead of the last
	// row's stamp.
	it("is the sync cursor plus k: vault, with the server's epoch, and a page's own last stamp when more remain", async () => {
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
		expect(Object.keys(cursor).sort()).toEqual(["e", "k", "s", "t"]);
		expect(cursor.k).toBe("vault");
		expect(cursor.e).toBe(await epochNow());
		// Mid-page: the position is the last returned row's own (txid, seq).
		expect(first.records.map((r) => r.id)).toEqual(["r1"]);
		expect(cursor.t).toBe(rows[0]?.txid);
		expect(cursor.s).toBe(rows[0]?.seq);

		// Caught up: the position is the cut, with the largest seq.
		const last = await a.pullUntil(1, first.cursor);
		expect(last.records.map((r) => r.id)).toEqual(["r2"]);
		expect(last.hasMore).toBe(false);
		const done = decode(last.cursor);
		expect(Object.keys(done).sort()).toEqual(["e", "k", "s", "t"]);
		expect(done.s).toBe(MAX_SEQ);
		expect(done.t).toMatch(/^\d+$/);
		// The cut is at or past the last row's txid: nothing below it is missing.
		expect(BigInt(done.t as string)).toBeGreaterThanOrEqual(
			BigInt(rows[1]?.txid as string),
		);
	});

	it("an account with nothing gets a cursor of the same shape, and the same cursor is accepted again", async () => {
		const a = await account("OFF");
		const page = await a.pull();
		expect(page.records).toEqual([]);
		expect(Object.keys(decode(page.cursor)).sort()).toEqual([
			"e",
			"k",
			"s",
			"t",
		]);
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
	// Mutation: adding a key-set check to readVaultChanges changes this (that
	// is PR1's decision 3, on purpose); removing the empty-page path breaks it.
	it("reads an empty page with a cursor, and the cursor is accepted again", async () => {
		const a = await account("none");
		const page = await a.pull();
		expect(page).toMatchObject({ records: [], hasMore: false });
		expect(decode(page.cursor).e).toBe(await epochNow());
		await expect(a.pull(page.cursor)).resolves.toMatchObject({ records: [] });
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
	it("is refused by the real reset: the hash, the keys, the rows and the epoch are as they were", async () => {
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
				hashed: "new-hash",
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
	// there fails the epoch compare.
	it("deletes the rows without tombstones and keeps the epoch, so the feed shows nothing happened and an old cursor still answers", async () => {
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
		// A device holding the old cursor is told nothing: an empty page, no 410.
		const after = await a.pull(before.cursor);
		expect(after.records).toEqual([]);
		// A device pulling from the start sees nothing too, not a tombstone.
		expect((await a.pull()).records).toEqual([]);
	});

	// This is what PR1's decision 3 changes (a cursor from another key set
	// answers 410): today the cursor does not know the key set.
	it("accepts a cursor from the old key set after turn-on again, and serves the new key's record from it", async () => {
		const a = await account("OFF");
		await a.write(a.wire("old", 0));
		const before = await a.pullUntil(1);
		await settle(a.id);
		await enableAgain(a.id);
		const fresh = a.wire("new", 0, { key: SECOND_KEY });
		await a.write(fresh);
		const page = await a.pullUntil(1, before.cursor);
		expect(page.records.map((r) => r.id)).toEqual(["new"]);
		expect(hex(page.records[0]?.ciphertext ?? null)).toBe(
			hex(fresh.ciphertext),
		);
	});
});
