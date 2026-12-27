/**
 * Writes that put a share back from a copy the server kept (the undo of a
 * delete, the undo of an edit that took somebody off, a correction), while the
 * person whose share it is turns protection on. The copy names her category,
 * which goes at that moment. The other person gets their write either way: her
 * category is on the share when they were first, and nothing of hers is when
 * she was.
 */
import { SEALED_COLUMNS } from "@retrospend/api-contract/protection-inventory";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { call } from "~/server/api/v1/core/__tests__/harness";
import { turnOn } from "~/server/api/v1/protection/__tests__/switch-phone";
import { lostRace } from "~/server/db-contention";
import { cleanUpKeys } from "~/server/services/protection/switch-test-support";
import { adminDb } from "~/test/pg-harness";
import { endsWithProtectionOff } from "~/test/protected-accounts";
import { Base } from "./changes";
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

const send = async (
	s: Scene,
	method: string,
	path: string,
	body: object,
	headers = s.betoHeaders,
) => {
	const res = await call(path, { method, headers, body, idempotent: true });
	const text = await res.text();
	return { status: res.status, body: JSON.parse(text), text };
};
const undo = (s: Scene, token: string) =>
	send(s, "POST", "/shared-expenses/undo", { token });
const herShare = (s: Scene, transactionId: string) =>
	adminDb.splitParticipant.findFirst({
		where: { transactionId, participantId: s.ana },
		select: { id: true, categoryId: true, categorySource: true },
	});

/** Each: what Beto did before, and the write that brings a share of hers from a copy; `where` finds it. */
const COPIES: Record<
	string,
	(s: Scene) => Promise<{
		write: () => ReturnType<typeof send>;
		where: () => Promise<string>;
	}>
> = {
	"the undo of a delete": async (s) => {
		const { body } = await send(s, "DELETE", `/shared-expenses/${s.dinner}`, {
			confirmUnsettled: true,
		});
		return { write: () => undo(s, body.undo), where: async () => s.dinner };
	},
	"the undo of an edit that took her off": async (s) => {
		const { body } = await send(s, "PUT", `/shared-expenses/${s.dinner}`, {
			amount: "40.00",
			currency: "USD",
			description: "Dinner",
			date: "2026-12-01",
			paidBy: { type: "user", id: s.beto },
			splitMode: "EQUAL",
			splitWith: [{ type: "user", id: s.beto }],
		});
		expect(await herShare(s, s.dinner)).toBeNull();
		return { write: () => undo(s, body.undo), where: async () => s.dinner };
	},
	"a correction of a settled cost": async (s) => {
		await adminDb.sharedTransaction.update({
			where: { id: s.dinner },
			data: { isLocked: true },
		});
		return {
			write: () =>
				send(s, "POST", `/shared-expenses/${s.dinner}/corrections`, {
					description: "Dinner",
					amount: "50.00",
					categoryId: null,
					paidBy: { type: "user", id: s.beto },
					splitMode: "EQUAL",
					splitWith: [
						{ type: "user", id: s.ana },
						{ type: "user", id: s.beto },
					],
				}),
			where: async () =>
				(
					await adminDb.sharedTransaction.findFirstOrThrow({
						where: { correctsId: s.dinner },
						select: { id: true },
					})
				).id,
		};
	},
};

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
