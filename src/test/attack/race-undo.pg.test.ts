/**
 * What the server keeps for another person's undo names nothing of someone who
 * is protected. And writes that put a share back from a copy the server kept (the undo of a
 * delete, the undo of an edit that took somebody off, a correction), while the
 * person whose share it is turns protection on. The copy names her category,
 * which goes at that moment. The other person gets their write either way: her
 * category is on the share when they were first, and nothing of hers is when
 * she was.
 */
import { SEALED_COLUMNS } from "@retrospend/api-contract/protection-inventory";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { turnOn } from "~/server/api/v1/protection/__tests__/switch-phone";
import { lostRace } from "~/server/db-contention";
import { userTransaction } from "~/server/db-tx";
import { cleanUpKeys } from "~/server/services/protection/switch-test-support";
import { asMobile } from "~/server/api/v1/core/__tests__/harness";
import { adminDb, createTestUser, fixtureDb } from "~/test/pg-harness";
import { endsWithProtectionOff } from "~/test/protected-accounts";
import { Base } from "./changes";
import { COPIES, edit, herShare, mergeAway, send, undo } from "./copies";
import { closeGates, openGates, overlap } from "./overlap";
import {
	expectNothingPlain,
	readyToTurnOn,
	type Scene,
	scene,
	sealAgain,
	stateOf,
	turnOffWhole,
} from "./scene";

endsWithProtectionOff();
vi.setConfig({ testTimeout: 60_000 });

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined, getAll: () => [] }),
}));
vi.mock("~/env", async (importOriginal) => {
	const actual = await importOriginal<typeof import("~/env")>();
	return {
		...actual,
		env: new Proxy(actual.env, {
			get: (target, key) =>
				key === "ADVANCED_PROTECTION_ENABLED" ? true : Reflect.get(target, key),
		}),
	};
});

let base: Base;
beforeAll(async () => {
	base = await Base.open();
	await openGates();
});
afterAll(async () => {
	await closeGates();
	await base.close();
	await cleanUpKeys();
});

describe.each(Object.entries(COPIES))("turning on, and %s", (_what, made) => {
	it("that is written and not committed when hers comes: her category is back, and sealed", async () => {
		const s = await scene();
		const { write, where } = await made(s);
		const { phone, sealed } = await readyToTurnOn(s);
		const race = await overlap(s.beto, write, () => turnOn(phone, sealed));
		expect([200, 201], race.first.text).toContain(race.first.status);
		expect(await race.second.json()).toMatchObject({
			code: "protection_rows_changed",
		});
		const share = await herShare(s, await where());
		expect(share).toMatchObject({
			categoryId: s.personal[0],
			categorySource: "USER",
		});
		const rows = await sealAgain(phone);
		await expectNothingPlain(base, s);
		await turnOffWhole(phone, rows);
		expect(await herShare(s, await where())).toEqual(share);
	});

	it("that comes when hers is written and not committed: it is done, with nothing of hers", async () => {
		const s = await scene();
		const { write, where } = await made(s);
		const { phone, sealed } = await readyToTurnOn(s);
		const race = await overlap(s.ana, () => turnOn(phone, sealed), write);
		expect(race.first.status).toBe(200);
		expect(race.waited).toBe(true);
		expect([200, 201], race.second.text).toContain(race.second.status);
		expect(await stateOf(s.ana)).toBe("ON");
		expect(await herShare(s, await where())).toMatchObject({
			categoryId: null,
			categorySource: null,
		});
		await expectNothingPlain(base, s);
	});
});

describe("what waits a day for the undo of his write", () => {
	const filedUnder = async (s: Scene) =>
		(
			await adminDb.sharedTransaction.findUnique({
				where: { id: s.filed },
				select: { categoryId: true },
			})
		)?.categoryId;

	const removal = (s: Scene) =>
		send(s, "DELETE", `/shared-expenses/${s.dinner}`, {
			confirmUnsettled: true,
		});
	const WRITES: Record<
		string,
		{
			run: (s: Scene) => ReturnType<typeof send>;
			/** Her category where the undo puts it back. */
			category: (s: Scene) => Promise<string | null | undefined>;
		}
	> = {
		"a delete": {
			run: removal,
			category: async (s) => (await herShare(s, s.dinner))?.categoryId,
		},
		"an edit that took her off": {
			run: (s) => edit(s, s.dinner, [{ type: "user", id: s.beto }]),
			category: async (s) => (await herShare(s, s.dinner))?.categoryId,
		},
		"an edit that dropped the category she filed the cost under": {
			run: (s) =>
				edit(s, s.filed, [
					{ type: "user", id: s.ana },
					{ type: "guest", id: s.guest },
				]),
			category: filedUnder,
		},
	};

	describe.each(Object.entries(WRITES))("%s", (_what, { run, category }) => {
		it("brings her category back while she is not protected", async () => {
			const s = await scene();
			const { status, body, text } = await run(s);
			expect(status, text).toBe(200);
			expect(await category(s)).toBeFalsy();
			expect((await undo(s, body.undo)).status).toBe(200);
			expect(await category(s)).toBe(s.personal[0]);
		});

		it("names nothing of hers once she is, and the undo still works", async () => {
			const s = await scene();
			const { body } = await run(s);
			const { phone, sealed } = await readyToTurnOn(s);
			expect((await turnOn(phone, sealed)).status).toBe(200);
			await expectNothingPlain(base, s);
			const back = await undo(s, body.undo);
			expect(back.status, back.text).toBe(200);
			expect(await category(s)).toBeNull();
			await expectNothingPlain(base, s);
		});
	});

	it("brings her category back when she merged it into another meanwhile, and took that back", async () => {
		const s = await scene();
		const { body } = await removal(s);
		const [category] = s.personal;
		const token = await mergeAway(s);
		const taken = await send(
			s,
			"POST",
			"/categories/undo",
			{ token },
			await asMobile(s.ana),
		);
		expect(taken.status, taken.text).toBe(200);
		expect((await undo(s, body.undo)).status).toBe(200);
		expect((await herShare(s, s.dinner))?.categoryId).toBe(category);
	});

	it("names none she merged away before she turned on, and keeps another person's", async () => {
		const s = await scene();
		const [category] = s.personal;
		const his = await fixtureDb.category.create({
			data: { userId: s.beto, name: "Dinners", color: "teal" },
		});
		await adminDb.splitParticipant.updateMany({
			where: { transactionId: s.dinner, participantId: s.beto },
			data: { categoryId: his.id, categorySource: "USER" },
		});
		const { body } = await removal(s);
		await mergeAway(s);
		await adminDb.category.delete({ where: { id: his.id } });
		const kept = async () =>
			(
				await adminDb.undoStashCategory.findMany({
					where: { userId: s.beto },
					select: { categoryId: true, categoryOwnerId: true },
				})
			).sort((a) => (a.categoryId === category ? -1 : 1));
		const ofHis = { categoryId: his.id, categoryOwnerId: s.beto };
		expect(await kept()).toEqual([
			{ categoryId: category, categoryOwnerId: s.ana },
			ofHis,
		]);
		const { phone, sealed } = await readyToTurnOn(s);
		expect((await turnOn(phone, sealed)).status).toBe(200);
		expect(await kept()).toEqual([ofHis]);
		const back = await undo(s, body.undo);
		expect(back.status, back.text).toBe(200);
		expect((await herShare(s, s.dinner))?.categoryId).toBeNull();
	});

	it("comes back without a category that is gone for good", async () => {
		const s = await scene();
		const { body } = await removal(s);
		await adminDb.category.delete({ where: { id: s.personal[0] } });
		expect((await undo(s, body.undo)).status).toBe(200);
		expect(await herShare(s, s.dinner)).toMatchObject({
			categoryId: null,
			categorySource: null,
		});
	});

	it("an edit that left her category alone does not tell him which it is", async () => {
		const s = await scene();
		const { body } = await send(s, "PUT", `/shared-expenses/${s.filed}`, {
			amount: "44.00",
			currency: "USD",
			description: "Dinner",
			date: "2026-12-01",
			categoryId: s.personal[0],
			paidBy: { type: "user", id: s.ana },
			splitMode: "EQUAL",
			projectId: s.project,
		});
		const said = Buffer.from(body.undo.split(".")[0], "base64url").toString();
		expect(said).toContain(s.filed);
		expect(said).not.toContain(s.personal[0]);
		expect((await undo(s, body.undo)).status).toBe(200);
		expect(await filedUnder(s)).toBe(s.personal[0]);
	});

	it("is gone with his stash, and no rule of the database lets a third person read it", async () => {
		const s = await scene();
		const { body } = await removal(s);
		const kept = () =>
			adminDb.undoStashCategory.count({ where: { userId: s.beto } });
		expect(await kept()).toBe(1);
		const { user: caro, db } = await createTestUser();
		await userTransaction(db, caro.id, async (tx) => {
			expect(await tx.undoStashCategory.count()).toBe(0);
		});
		expect((await undo(s, body.undo)).status).toBe(200);
		expect(await kept()).toBe(0);
	});
});

describe("a write that no lock saves", () => {
	it("is told to come again when the category it names goes: every such key is known", async () => {
		const keys = await adminDb.$queryRaw<{ name: string }[]>`
			SELECT conname::text AS "name" FROM pg_constraint
			WHERE contype = 'f'
			  AND conrelid::regclass::text = ANY(${Object.values(SEALED_COLUMNS).map(
					(t) => t.table,
				)}::text[])
			  AND confrelid IN ('category'::regclass, 'envelope'::regclass)`;
		expect(keys.length).toBeGreaterThanOrEqual(4);
		const failed = (index: string) => ({
			code: "P2003",
			meta: { driverAdapterError: { cause: { constraint: { index } } } },
		});
		expect(keys.filter((k) => !lostRace(failed(k.name)))).toEqual([]);
		// Not every foreign key: a person that is not there stays a fault.
		expect(lostRace(failed("expense_userId_fkey"))).toBe(false);
	});

	it("her own choice of a category, sent as she turns on elsewhere", async () => {
		const s = await scene();
		const { phone, sealed } = await readyToTurnOn(s);
		const race = await overlap(
			s.ana,
			() => turnOn(phone, sealed),
			() =>
				send(
					s,
					"POST",
					"/budget/share-category",
					{ transactionId: s.dinner, categoryId: s.personal[0] },
					phone.headers as never,
				),
		);
		expect(race.first.status).toBe(200);
		expect(race.second).toMatchObject({ status: 503, body: { code: "busy" } });
	});
});
