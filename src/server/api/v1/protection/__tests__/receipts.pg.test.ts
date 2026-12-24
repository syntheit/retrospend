/**
 * The receipt of a turn-off: what another phone checks before it believes a
 * server that says protection is off. The server stores it with the change of
 * state and shows every one, in either state, to its owner only. It compares
 * the receipt's head with the vault's and cannot check the tag.
 */
import { randomBytes } from "node:crypto";
import {
	contract,
	PROTECTION_MAX_RECEIPTS,
	type ProtectionStateDto,
} from "@retrospend/api-contract";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createUserScopedDb } from "~/server/db";
import { cleanUpKeys } from "~/server/services/protection/switch-test-support";
import { anonymizeAndDeleteUser } from "~/server/services/user-deletion.service";
import {
	adminDb,
	apiKeyFor,
	asMobile,
	call,
	createTestUser,
	expectBody,
	expectProblem,
} from "../../core/__tests__/harness";
import {
	digest,
	exportAll,
	newPhone,
	newTag,
	type Phone,
	protect,
	stage,
	turnOff,
	turnOn,
	upload,
} from "./switch-phone";
import { protectedSmall } from "./switch-small";

vi.setConfig({ testTimeout: 60_000 });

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

afterAll(cleanUpKeys);

const read = async (headers: Record<string, string>) =>
	expectBody<ProtectionStateDto>(
		await call("/me/protection", { headers }),
		contract.protection.state,
	);
const kept = (dto: ProtectionStateDto) =>
	dto.receipts.map(({ head, tag }) => ({ head, tag }));
const reasonOf = async (res: Response) =>
	((await res.json()) as { reason?: string }).reason;

/** A protected account whose rows are staged, ready to turn off. */
async function staged() {
	const s = await protectedSmall();
	await stage(s.phone, s.rows);
	return s;
}

const receiptOf = (phone: Phone, tag = newTag()) => ({
	head: phone.head.version,
	tag,
});

describe("the receipt of a turn-off", () => {
	it("comes back byte for byte, to another phone of the account, with the flag off too", async () => {
		const s = await staged();
		expect(await read(s.phone.headers)).toEqual({ state: "ON", receipts: [] });
		// Every byte value over the runs, the edges among them.
		const tag = Buffer.concat([
			Buffer.from([0, 255, 251, 239, 190, 62, 63]),
			randomBytes(25),
		]).toString("base64url");
		const receipt = receiptOf(s.phone, tag);
		expect((await turnOff(s.phone, s.rows, { receipt })).status).toBe(200);
		const other = await asMobile(s.userId);
		flag.on = false;
		try {
			const dto = await read(other);
			expect(dto.state).toBe("OFF");
			expect(kept(dto)).toEqual([receipt]);
			expect(
				Date.now() - new Date(dto.receipts[0]?.createdAt ?? 0).getTime(),
			).toBeLessThan(60_000);
		} finally {
			flag.on = true;
		}
	});

	it("is required, with a tag of 32 bytes and a whole number", async () => {
		const s = await staged();
		const good = receiptOf(s.phone);
		await expectProblem(
			await turnOff(s.phone, s.rows, { receipt: null }),
			400,
			"validation_failed",
		);
		const bad = [
			{ ...good, tag: randomBytes(31).toString("base64url") },
			{ ...good, tag: randomBytes(33).toString("base64url") },
			// Decodes to the same bytes as another text: it would not come back as sent.
			{ ...good, tag: `${"A".repeat(42)}B` },
			{ ...good, head: 0 },
			{ ...good, head: 1.5 },
			{ ...good, head: Number.MAX_SAFE_INTEGER + 1 },
		];
		for (const receipt of bad)
			await expectProblem(
				await turnOff(s.phone, s.rows, { receipt }),
				400,
				"validation_failed",
			);
		expect(await read(s.phone.headers)).toEqual({ state: "ON", receipts: [] });
	});

	it("is refused for another head than the commit's, and nothing changes", async () => {
		const s = await staged();
		for (const head of [
			s.phone.head.version + 1,
			Math.max(1, s.phone.head.version - 1),
		].filter((h) => h !== s.phone.head.version)) {
			const res = await turnOff(s.phone, s.rows, {
				receipt: { head, tag: newTag() },
			});
			expect([res.status, await reasonOf(res)]).toEqual([
				400,
				"receipt_mismatch",
			]);
		}
		// Nor can both name a head the vault is not at.
		const ahead = { ...s.phone, head: { ...s.phone.head, version: 99 } };
		const res = await turnOff(ahead, s.rows);
		expect([res.status, await reasonOf(res)]).toEqual([409, "stale"]);
		expect(await read(s.phone.headers)).toEqual({ state: "ON", receipts: [] });
		expect(await adminDb.expense.count({ where: { userId: s.userId } })).toBe(
			0,
		);
	});

	it("is not left by a commit that rolls back", async () => {
		const s = await staged();
		// The last write of the commit fails: the receipt was written before it.
		await adminDb.$executeRawUnsafe(`
			CREATE FUNCTION refuse_entry() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN RAISE EXCEPTION 'no entry'; END $$`);
		await adminDb.$executeRaw`
			CREATE TRIGGER refuse_entry BEFORE INSERT ON "event_log" FOR EACH ROW EXECUTE FUNCTION refuse_entry()`;
		try {
			expect((await turnOff(s.phone, s.rows)).status).toBe(500);
		} finally {
			await adminDb.$executeRaw`DROP TRIGGER refuse_entry ON "event_log"`;
			await adminDb.$executeRaw`DROP FUNCTION refuse_entry()`;
		}
		expect(await read(s.phone.headers)).toEqual({ state: "ON", receipts: [] });
		expect((await turnOff(s.phone, s.rows)).status).toBe(200);
	});

	it("stays when protection goes on and off again: every one, newest first, in either state", async () => {
		const s = await staged();
		const first = receiptOf(s.phone);
		expect((await turnOff(s.phone, s.rows, { receipt: first })).status).toBe(
			200,
		);
		const again = await newPhone(s.userId);
		const rows = await protect(again);
		expect(await read(again.headers)).toMatchObject({ state: "ON" });
		expect(kept(await read(again.headers))).toEqual([first]);
		await stage(again, rows);
		const second = receiptOf(again);
		expect((await turnOff(again, rows, { receipt: second })).status).toBe(200);
		expect(kept(await read(again.headers))).toEqual([second, first]);
	});

	it("is its owner's alone, over the API and in the database, and nobody's to change there", async () => {
		const s = await staged();
		expect((await turnOff(s.phone, s.rows)).status).toBe(200);
		const { user: bob } = await createTestUser();
		expect(await read(await asMobile(bob.id))).toEqual({
			state: "OFF",
			receipts: [],
		});
		const bobs = createUserScopedDb(bob.id);
		expect(await bobs.protectionReceipt.findMany()).toEqual([]);
		const own = createUserScopedDb(s.userId);
		expect(await own.protectionReceipt.count()).toBe(1);
		const denied = /permission denied/i;
		await expect(own.protectionReceipt.deleteMany()).rejects.toThrow(denied);
		await expect(
			own.protectionReceipt.updateMany({ data: { head: 9n } }),
		).rejects.toThrow(denied);
		await expect(
			own.protectionReceipt.create({
				data: { userId: s.userId, head: 1n, tag: new Uint8Array(32) },
			}),
		).rejects.toThrow(denied);
		// A token and a device session have no business here.
		await expectProblem(
			await call("/me/protection", {
				headers: { "x-api-key": await apiKeyFor(s.userId, ["read"]) },
			}),
			403,
			"missing_scope",
		);
	});

	it("goes with the account, and comes back with a backup like any row", async () => {
		const s = await staged();
		const receipt = receiptOf(s.phone);
		expect((await turnOff(s.phone, s.rows, { receipt })).status).toBe(200);
		const { userId } = s;
		// As a dump holds it and a restore writes it: each row as text, on the owner connection.
		const dumped = await adminDb.$queryRaw<{ row: string }[]>`
			SELECT r::text AS "row" FROM "protection_receipt" r WHERE "userId" = ${userId}`;
		expect(dumped).toHaveLength(1);
		await adminDb.$executeRaw`DELETE FROM "protection_receipt" WHERE "userId" = ${userId}`;
		await adminDb.$executeRaw`
			INSERT INTO "protection_receipt" SELECT (${dumped[0]?.row}::"protection_receipt").*`;
		expect(kept(await read(s.phone.headers))).toEqual([receipt]);
		await anonymizeAndDeleteUser(adminDb, userId, "x@y.invalid", null);
		expect(await adminDb.protectionReceipt.count({ where: { userId } })).toBe(
			0,
		);
	});
});

describe("as many receipts as are kept", () => {
	const fill = (userId: string, count: number) =>
		adminDb.protectionReceipt.createMany({
			data: Array.from({ length: count }, (_, i) => ({
				userId,
				head: BigInt(i + 1),
				tag: new Uint8Array(32),
				createdAt: new Date(Date.UTC(2026, 0, 1, 0, i)),
			})),
		});

	it("refuses to turn off instead of dropping one, and to turn on before that, so nobody is left protected", async () => {
		const s = await staged();
		await fill(s.userId, PROTECTION_MAX_RECEIPTS - 1);
		// The last one fits, and all of them are shown.
		expect((await turnOff(s.phone, s.rows)).status).toBe(200);
		expect((await read(s.phone.headers)).receipts).toHaveLength(
			PROTECTION_MAX_RECEIPTS,
		);
		const phone = await newPhone(s.userId);
		const rows = await exportAll(phone);
		await upload(phone, rows);
		const on = await turnOn(phone, await digest(rows));
		expect([on.status, await reasonOf(on)]).toEqual([409, "receipts_full"]);
		expect((await read(s.phone.headers)).state).toBe("OFF");

		const full = await staged();
		await fill(full.userId, PROTECTION_MAX_RECEIPTS);
		const off = await turnOff(full.phone, full.rows);
		expect([off.status, await reasonOf(off)]).toEqual([409, "receipts_full"]);
		expect((await read(full.phone.headers)).state).toBe("ON");
	});
});
