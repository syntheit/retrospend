/**
 * DELETE /vault: the sealed copies a turn-on left go while protection is off, and
 * its answer says that no commit sent before it can land any more. The races are
 * real transactions, each held at a lock the test has.
 */
import { contract } from "@retrospend/api-contract";
import type { WireRecord } from "@retrospend/api-contract/protection-rows";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { lockName } from "~/server/db.sql";
import {
	addKeys,
	cleanUpKeys,
} from "~/server/services/protection/switch-test-support";
import {
	type Sealer,
	sealer,
	writeOf,
} from "~/server/services/vault/vault-test-support";
import { holdLock, holdSetLock } from "~/test/locks";
import { createTestUser, fixtureDb } from "~/test/pg-harness";
import { endsWithProtectionOff } from "~/test/protected-accounts";
import { expectProblem } from "../../core/__tests__/harness";
import {
	digest,
	exportAll,
	newPhone,
	type Phone,
	turnOn,
	upload,
} from "../../protection/__tests__/switch-phone";
import { protectedSmall } from "../../protection/__tests__/switch-small";
import {
	accountWithKeys,
	accountWithoutKeys,
	adminDb,
	call,
	cleanUpVaultTests,
	expectBody,
	mobileHeaders,
	post,
	toWire,
	webHeaders,
} from "./vault-route-support";

endsWithProtectionOff();

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined, getAll: () => [] }),
}));
const flag = vi.hoisted(() => ({ on: true }));
vi.mock("~/env", async (importOriginal) => {
	const actual = await importOriginal<typeof import("~/env")>();
	return {
		...actual,
		env: new Proxy(actual.env, {
			get: (target, key) =>
				key === "ADVANCED_PROTECTION_ENABLED"
					? flag.on
					: Reflect.get(target, key),
		}),
	};
});

let seal: Sealer;
beforeAll(async () => {
	seal = await sealer();
});
afterAll(async () => {
	await cleanUpVaultTests();
	await cleanUpKeys();
});

const empty = (
	headers: Record<string, string>,
	idempotent: boolean | string = true,
) => call("/vault", { method: "DELETE", headers, idempotent });
const removedBy = async (res: Response) =>
	(await expectBody<{ removed: number }>(res, contract.vault.empty)).removed;
const held = (userId: string) =>
	adminDb.vaultRecord.count({ where: { userId } });
const stateOf = async (userId: string) =>
	(
		await adminDb.user.findUniqueOrThrow({
			where: { id: userId },
			select: { protectionState: true },
		})
	).protectionState;

/** An account whose rows are sealed and uploaded, right before the commit. */
async function readyToTurnOn(): Promise<{ phone: Phone; rows: WireRecord[] }> {
	const { user } = await createTestUser();
	await addKeys(user.id);
	await fixtureDb.category.create({
		data: { userId: user.id, name: "Food", color: "teal" },
	});
	const phone = await newPhone(user.id);
	const rows = await exportAll(phone);
	await upload(phone, rows);
	expect(await held(user.id)).toBe(rows.length + 1);
	return { phone, rows };
}
/** Two backends of this database wait at a lock. */
const bothWait = () =>
	vi.waitFor(
		async () => {
			const [row] = await adminDb.$queryRaw<{ n: number }[]>`
				SELECT count(*)::int AS n FROM pg_stat_activity
				WHERE datname = current_database() AND wait_event_type = 'Lock'`;
			expect(row?.n).toBeGreaterThanOrEqual(2);
		},
		{ timeout: 30_000, interval: 50 },
	);

describe("emptying the vault", () => {
	it("takes every record and no row, and nothing of another account", async () => {
		const { phone, rows } = await readyToTurnOn();
		const other = await readyToTurnOn();
		const others = await held(other.phone.userId);
		expect(await removedBy(await empty(phone.headers))).toBe(rows.length + 1);
		expect(await held(phone.userId)).toBe(0);
		expect(await exportAll(phone)).toEqual(rows);
		expect(await held(other.phone.userId)).toBe(others);
		expect(await removedBy(await empty(phone.headers))).toBe(0);
	});

	it("is refused while protection is on, whatever its phone thinks, and the vault is whole", async () => {
		const s = await protectedSmall();
		const vault = await held(s.userId);
		const res = await empty(s.phone.headers);
		expect(res.status).toBe(409);
		expect(await res.json()).toMatchObject({
			code: "conflict",
			reason: "wrong_state",
		});
		expect(await held(s.userId)).toBe(vault);
	});

	it("works without a key set, and on a server that does not offer protection", async () => {
		const userId = await accountWithKeys();
		const headers = await mobileHeaders(userId, 121);
		await post(headers, [toWire(writeOf(seal, userId, "a", 0))]);
		await adminDb.protectionKeySet.deleteMany({ where: { userId } });
		expect(await held(userId)).toBe(1);
		flag.on = false;
		try {
			expect(await removedBy(await empty(headers))).toBe(1);
		} finally {
			flag.on = true;
		}
		const none = await accountWithoutKeys();
		expect(await removedBy(await empty(await mobileHeaders(none, 122)))).toBe(
			0,
		);
	});

	it("answers the vault scope only, needs a key, and counts with the uploads", async () => {
		const userId = await accountWithKeys();
		const headers = await mobileHeaders(userId, 123);
		await expectProblem(
			await empty(await webHeaders(userId, 124)),
			403,
			"missing_scope",
		);
		await expectProblem(
			await empty(headers, false),
			400,
			"idempotency_key_required",
		);
		await adminDb.apiRateLimit.upsert({
			where: { key: `vault-writes:${userId}` },
			create: {
				key: `vault-writes:${userId}`,
				count: 30,
				windowStart: new Date(),
			},
			update: { count: 30, windowStart: new Date() },
		});
		await expectProblem(await empty(headers), 429, "rate_limited");
	});

	it("a key that was used answers for the first time, and empties nothing", async () => {
		const userId = await accountWithKeys();
		const headers = await mobileHeaders(userId, 125);
		const write = () => post(headers, [toWire(writeOf(seal, userId, "a", 0))]);
		await write();
		expect(await removedBy(await empty(headers, "emptied-once-0001"))).toBe(1);
		await write();
		expect(await removedBy(await empty(headers, "emptied-once-0001"))).toBe(1);
		expect(await held(userId)).toBe(1);
	});
});

describe("emptying the vault while something else is at work", () => {
	/** A turn-on that holds the account and waits for the key set, and an emptying that came after it. */
	async function overlapping(
		digestOf: (rows: WireRecord[]) => Promise<string>,
	) {
		const { phone, rows } = await readyToTurnOn();
		const text = await digestOf(rows);
		let emptied: Promise<Response> | undefined;
		const on = await holdSetLock(
			phone.userId,
			async () => {
				emptied = empty(phone.headers);
				await bothWait();
			},
			() => turnOn(phone, text),
		);
		return { phone, on, emptied: await (emptied as Promise<Response>) };
	}

	it("waits for a turn-on, and is refused once that landed: its vault is whole", async () => {
		const { phone, on, emptied } = await overlapping(digest);
		expect(on.status).toBe(200);
		expect(emptied.status).toBe(409);
		expect((await emptied.json()).reason).toBe("wrong_state");
		expect(await stateOf(phone.userId)).toBe("ON");
		expect(await held(phone.userId)).toBeGreaterThan(1);
	}, 60_000);

	it("waits for a turn-on that comes to nothing, and then empties", async () => {
		const { phone, on, emptied } = await overlapping(async () =>
			"A".repeat(43),
		);
		expect(on.status).toBe(409);
		expect(await removedBy(emptied)).toBeGreaterThan(1);
		expect(await stateOf(phone.userId)).toBe("OFF");
		expect(await held(phone.userId)).toBe(0);
	}, 60_000);

	it("waits as long as a commit may take, not only as long as a small write", async () => {
		const { phone } = await readyToTurnOn();
		const emptied = await holdLock(
			(tx) =>
				tx.$queryRaw`SELECT 1 FROM "user" WHERE "id" = ${phone.userId} FOR NO KEY UPDATE`,
			// Longer than a transaction gets that names no time of its own.
			() => new Promise((done) => setTimeout(done, 5_500)),
			() => empty(phone.headers),
		);
		expect(await removedBy(emptied)).toBeGreaterThan(1);
	}, 60_000);

	it("waits for an upload, whose records go too", async () => {
		const userId = await accountWithKeys();
		const headers = await mobileHeaders(userId, 126);
		let emptied: Promise<Response> | undefined;
		// An upload holds the key set by the time it counts what there is.
		const uploaded = await holdLock(
			(tx) => lockName(tx, `vault-room:${userId}`),
			async () => {
				emptied = empty(headers);
				await bothWait();
			},
			() => post(headers, [toWire(writeOf(seal, userId, "late", 0))]),
		);
		expect(uploaded.status).toBe(200);
		expect(await removedBy(await (emptied as Promise<Response>))).toBe(1);
		expect(await held(userId)).toBe(0);
	}, 60_000);
});
