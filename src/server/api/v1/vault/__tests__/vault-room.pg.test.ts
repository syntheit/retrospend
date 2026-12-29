/**
 * What an account may store in its vault in all (services/vault/room.ts),
 * through the route and at the real limits: a batch past either is refused
 * whole with 409 vault_full, one that adds nothing goes through, and a batch
 * that waited counts what the one before it stored.
 */
import {
	contract,
	VAULT_MAX_BYTES,
	VAULT_MAX_RECORD_BYTES,
	VAULT_MAX_RECORDS,
} from "@retrospend/api-contract";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { requireRoom } from "~/server/services/vault/room";
import {
	type Sealer,
	sealer,
	writeOf,
} from "~/server/services/vault/vault-test-support";
import { holdLock } from "~/test/locks";
import { expectProblem } from "../../core/__tests__/harness";
import {
	accountWithKeys,
	adminDb,
	cleanUpVaultTests,
	expectBody,
	mobileHeaders,
	post,
	toWire,
} from "./vault-route-support";

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));
vi.setConfig({ testTimeout: 120_000 });

let seal: Sealer;
beforeAll(async () => {
	seal = await sealer();
});
afterAll(cleanUpVaultTests);

/** Shortest record the table takes. */
const SMALL = 58 + 64;

/**
 * Records `<name>1` to `<name>n` of `bytes` each at version 1; the server never
 * opens them. In many short transactions: an open one holds back every feed of
 * the server, and in one piece this took over 20 seconds on GitHub.
 */
async function fill(userId: string, name: string, n: number, bytes: number) {
	const atOnce = Math.max(1, Math.min(2_000, Math.floor(8_000_000 / bytes)));
	for (let from = 1; from <= n; from += atOnce)
		await adminDb.$executeRaw`
			INSERT INTO "vault_record" ("userId", "id", "collectionId", "entity", "version", "ciphertext")
			SELECT ${userId}, ${name} || g, 'col1', 40, 1,
			       '\\x0101'::bytea || convert_to(repeat('x', ${bytes - 2}::int), 'UTF8')
			FROM generate_series(${from}::int, ${Math.min(n, from + atOnce - 1)}::int) g`;
}

async function account(ip: number) {
	const id = await accountWithKeys();
	const headers = await mobileHeaders(id, ip);
	const write = (
		record: string,
		base = 0,
		over: Parameters<typeof writeOf>[4] = {},
	) => toWire(writeOf(seal, id, record, base, over));
	return {
		id,
		write,
		send: (...writes: ReturnType<typeof write>[]) => post(headers, writes),
		count: () => adminDb.vaultRecord.count({ where: { userId: id } }),
	};
}
const note = (length: number) => ({ record: { note: "x".repeat(length) } });
const goes = async (res: Response) =>
	void (await expectBody(res, contract.vault.writes));
const isFull = (res: Response) => expectProblem(res, 409, "vault_full");

describe("the records an account may hold", () => {
	it("are counted with the deleted ones: past the limit nothing of a batch is stored, and edits and deletions still are", async () => {
		const a = await account(80);
		await fill(a.id, "r", VAULT_MAX_RECORDS - 1, SMALL);
		await isFull(await a.send(a.write("new1"), a.write("new2")));
		expect(await a.count()).toBe(VAULT_MAX_RECORDS - 1);
		await goes(await a.send(a.write("new1")));
		await isFull(await a.send(a.write("new2"), a.write("r1", 1)));
		// Nothing new in it.
		await goes(await a.send(a.write("r1", 1)));
		await goes(await a.send(a.write("r2", 1, { tombstone: true })));
		// The tombstone stays, so it made no room.
		await isFull(await a.send(a.write("new2")));
		expect(await a.count()).toBe(VAULT_MAX_RECORDS);
	});

	it("are another account's own: a full one stops nobody else", async () => {
		const [a, b] = [await account(81), await account(82)];
		await fill(a.id, "r", VAULT_MAX_RECORDS, SMALL);
		await isFull(await a.send(a.write("new")));
		await goes(await b.send(b.write("new")));
	});
});

describe("the bytes an account may hold", () => {
	it("go down with a deletion or a shorter record, which makes room again", async () => {
		const a = await account(83);
		const whole = Math.floor(VAULT_MAX_BYTES / VAULT_MAX_RECORD_BYTES);
		await fill(a.id, "big", whole, VAULT_MAX_RECORD_BYTES);
		// Down to less than two of the smallest.
		const left = VAULT_MAX_BYTES - whole * VAULT_MAX_RECORD_BYTES;
		const rest = Math.floor((left - 58) / 64) * 64 + 58 - 128;
		await fill(a.id, "rest", 1, rest);
		await goes(await a.send(a.write("one")));
		await isFull(await a.send(a.write("two")));
		await isFull(await a.send(a.write("one", 1, note(1000))));
		await goes(await a.send(a.write("one", 1)));
		await goes(
			await a.send(
				a.write("big1", 1, { tombstone: true }),
				a.write("two", 0, note(1000)),
			),
		);
		await goes(await a.send(a.write("one", 2, note(1000))));
	});
});

describe("an account that is past a limit already", () => {
	it("still changes and deletes what it has, by records and by bytes", async () => {
		const many = await account(85);
		await fill(many.id, "r", VAULT_MAX_RECORDS + 5, SMALL);
		await goes(await many.send(many.write("r1", 1, note(500))));
		await goes(await many.send(many.write("r2", 1, { tombstone: true })));
		await isFull(await many.send(many.write("new")));

		const large = await account(86);
		const over = Math.ceil(VAULT_MAX_BYTES / VAULT_MAX_RECORD_BYTES) + 2;
		await fill(large.id, "big", over, VAULT_MAX_RECORD_BYTES);
		await goes(await large.send(large.write("big1", 1)));
		await goes(await large.send(large.write("big1", 2)));
		await isFull(await large.send(large.write("big1", 3, note(500))));
		// Still over, by one record.
		await goes(await large.send(large.write("big1", 3, { tombstone: true })));
	});
});

describe("batches sent at once", () => {
	it("cannot pass the limit together: the second waits and counts the first", async () => {
		const a = await account(84);
		await fill(a.id, "r", VAULT_MAX_RECORDS - 1, SMALL);
		const second = await holdLock(
			// The first batch, counted and not committed.
			(tx) => requireRoom(tx, a.id, []),
			async (tx) => {
				await tx.$executeRaw`
					INSERT INTO "vault_record" ("userId", "id", "collectionId", "entity", "version", "ciphertext")
					SELECT "userId", 'first', "collectionId", "entity", 1, "ciphertext"
					FROM "vault_record" WHERE "userId" = ${a.id} AND "id" = 'r1'`;
			},
			() => a.send(a.write("second")),
		);
		await isFull(second);
		expect(await a.count()).toBe(VAULT_MAX_RECORDS);
	});
});
