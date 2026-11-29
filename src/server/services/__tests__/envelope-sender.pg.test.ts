/**
 * The phone's wire for a queued envelope edit (@retrospend/api-client
 * envelope-wire.ts) over the real v1 routes: a set-target and a rename or
 * regroup are written under the entry's change id, checked against the
 * version the entry rests on, and answered with the envelope's own version,
 * which is what an ack adopts. A stale version, a used change id and a refused
 * reference arrive with the stable reason the sender parks on, and write
 * nothing. A sent edit is taken back by its change id with the latest version
 * the device knows: the undo of a newer edit moves the version again, so an
 * edit's own answered version is stale by then.
 *
 * Hand-derived, ARS home, the world of movement-characterization-fixture.ts:
 * Rent (Bills) Monthly 500.00 set aside, Dining (Spending) Monthly 200.00
 * refill. Versions are counted from the one the database holds at the start
 * (v0): every edit that writes moves the envelope's version once, a rename
 * (a name sent, even the same text) once, and an undo once more:
 *   rename Dining (v0 -> v0+1), regroup (v0+2), undo regroup (v0+3),
 *   undo rename (v0+4).
 */
import { randomUUID } from "node:crypto";
import type { RetrospendClient } from "@retrospend/api-client";
import { budgetRefusalOf } from "@retrospend/api-client/budget-wire";
import {
	dispatchEnvelope,
	ENVELOPE_TARGET_ENTITY,
	ENVELOPE_UPDATE_ENTITY,
	previewEnvelope,
	undoEnvelopeChange,
} from "@retrospend/api-client/envelope-wire";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
	changeRows,
	envelopeRow,
} from "~/server/api/v1/budget/__tests__/edit-characterization-fixture";
import {
	arsWorld,
	installRates,
	uuid,
	type World,
} from "~/server/api/v1/budget/__tests__/movement-characterization-fixture";
import { rotatingClient } from "~/test/parity/pull";
import { adminDb } from "~/test/pg-harness";

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));

beforeAll(async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	await installRates();
});
afterAll(() => {
	vi.useRealTimers();
});

const optionsFor = (key: string) =>
	({
		context: { idempotencyKey: key },
		signal: new AbortController().signal,
	}) as never;

const MONTHLY = (amount: string) => ({
	kind: "MONTHLY",
	amount,
	mode: "REFILL",
	cadence: "MONTH",
});

async function world() {
	const w: World = await arsWorld();
	const api = rotatingClient(w.userId) as RetrospendClient;
	const dining = w.ids.Dining as string;
	const groups = await adminDb.envelopeGroup.findMany({
		where: { bookId: w.bookId },
	});
	const bills = groups.find((g) => g.name === "Bills")?.id as string;
	const entry = (
		entity: string,
		clientId: string,
		baseVersion: string | { after: string },
		payload: Record<string, unknown>,
	) => ({
		clientId,
		entity,
		kind: "update",
		baseVersion,
		payload: { envelopeId: dining, ...payload },
	});
	const rename = (id: string, base: string, name: string) =>
		entry(ENVELOPE_UPDATE_ENTITY, id, base, { name, title: "Dining" });
	const regroup = (id: string, base: string, groupId: string | null) =>
		entry(ENVELOPE_UPDATE_ENTITY, id, base, { groupId });
	const target = (id: string, base: string, amount: string) =>
		entry(ENVELOPE_TARGET_ENTITY, id, base, {
			kind: "MONTHLY",
			target: MONTHLY(amount),
		});
	const row = () => envelopeRow(w, "Dining");
	const version = async () => (await row()).version;
	return { w, api, dining, bills, rename, regroup, target, row, version };
}

const refusedWith = (error: unknown) => ({
	status: (error as { status?: number }).status,
	code: (error as { code?: string }).code,
	reason: budgetRefusalOf(error)?.reason,
});

describe("an envelope edit sent over the real routes", () => {
	it("a set-target goes out under its change id with the version it read, and the answer's version is the database's", async () => {
		const { w, api, target, version } = await world();
		const v0 = await version();
		const id = uuid();
		const sent = await dispatchEnvelope(
			api,
			target(id, String(v0), "300000.00"),
			optionsFor(id),
		);
		expect(sent.version).toBe(String(v0 + 1));
		expect(sent.version).toBe(String(await version()));
		expect(sent.undo).not.toBe("");
		const stored = await adminDb.envelope.findUniqueOrThrow({
			where: { id: w.ids.Dining as string },
		});
		// 300,000.00 as typed: ARS has two digits.
		expect(String(stored.targetAmount)).toBe("300000");
		expect((await changeRows(w)).map((c) => [c.id, c.kind])).toEqual([
			[id, "SET_TARGET"],
		]);
	});

	it("a rename names `name` and moves the version once, even with the same text; a regroup names none and leaves the name", async () => {
		const { api, bills, rename, regroup, row, version } = await world();
		const v0 = await version();
		const first = uuid();
		const same = await dispatchEnvelope(
			api,
			rename(first, String(v0), "Dining"),
			optionsFor(first),
		);
		// A name sent is a rename: the same text still steps the version.
		expect(same.version).toBe(String(v0 + 1));
		const second = uuid();
		const moved = await dispatchEnvelope(
			api,
			regroup(second, same.version as string, bills),
			optionsFor(second),
		);
		expect(moved.version).toBe(String(v0 + 2));
		expect(await row()).toMatchObject({ name: "Dining", groupId: bills });
	});

	it("a second edit chained on the first's answer lands on the version that answer named", async () => {
		const { api, rename, target, row, version } = await world();
		const v0 = await version();
		const first = uuid();
		const second = uuid();
		const a = await dispatchEnvelope(
			api,
			rename(first, String(v0), "Eating out"),
			optionsFor(first),
		);
		// The outbox writes the first answer into the second entry's base.
		const b = await dispatchEnvelope(
			api,
			target(second, a.version as string, "250000.00"),
			optionsFor(second),
		);
		expect(a.version).toBe(String(v0 + 1));
		expect(b.version).toBe(String(v0 + 2));
		expect(await row()).toMatchObject({ name: "Eating out", version: v0 + 2 });
	});

	it("a resend under the same key and change id writes nothing more (a lost answer is a replay)", async () => {
		const { api, rename, row, version } = await world();
		const v0 = await version();
		const id = uuid();
		const entry = rename(id, String(v0), "Eating out");
		const first = await dispatchEnvelope(api, entry, optionsFor(id));
		const again = await dispatchEnvelope(api, entry, optionsFor(id));
		expect(again).toEqual(first);
		expect((await row()).version).toBe(v0 + 1);
	});
});

describe("a refused edit carries the reason the sender parks on, and writes nothing", () => {
	it("a version another change moved: 409, budget_envelope_changed", async () => {
		const { api, rename, target, row, version } = await world();
		const v0 = await version();
		const other = uuid();
		await dispatchEnvelope(
			api,
			rename(other, String(v0), "Eating out"),
			optionsFor(other),
		);
		const id = uuid();
		const error = await dispatchEnvelope(
			api,
			target(id, String(v0), "300000.00"),
			optionsFor(id),
		).catch((e: unknown) => e);
		expect(refusedWith(error)).toEqual({
			status: 409,
			code: "conflict",
			reason: "budget_envelope_changed",
		});
		expect((await row()).version).toBe(v0 + 1);
		// Re-based on the version it now holds, the same edit is taken.
		const again = uuid();
		await dispatchEnvelope(
			api,
			target(again, String(v0 + 1), "300000.00"),
			optionsFor(again),
		);
		expect((await row()).version).toBe(v0 + 2);
	});

	it("a change id the server holds under other figures: 409, budget_id_reused", async () => {
		const { api, rename, row, version } = await world();
		const v0 = await version();
		const id = uuid();
		await dispatchEnvelope(
			api,
			rename(id, String(v0), "Eating out"),
			optionsFor(id),
		);
		// The same change id under another key (the replay window passed): never a second write.
		const error = await dispatchEnvelope(
			api,
			rename(id, String(v0 + 1), "Dining out"),
			optionsFor(uuid()),
		).catch((e: unknown) => e);
		expect(refusedWith(error)).toEqual({
			status: 409,
			code: "conflict",
			reason: "budget_id_reused",
		});
		expect(await row()).toMatchObject({ name: "Eating out", version: v0 + 1 });
	});

	it("a target that follows a recurring expense the server does not hold: refused with a reason, nothing written", async () => {
		const { api, w, version } = await world();
		const v0 = await version();
		const id = uuid();
		const error = await dispatchEnvelope(
			api,
			{
				clientId: id,
				entity: ENVELOPE_TARGET_ENTITY,
				kind: "update",
				baseVersion: String(v0),
				payload: {
					envelopeId: w.ids.Rent,
					kind: "BILL",
					target: {
						kind: "BILL_TEMPLATE",
						templateId: randomUUID(),
						dueDate: "2026-12-20",
					},
				},
			},
			optionsFor(id),
		).catch((e: unknown) => e);
		const got = refusedWith(error);
		expect(["budget_invalid", "budget_not_found"]).toContain(got.reason);
		expect((await changeRows(w)).length).toBe(0);
	});

	it("an envelope that is not in the book: 404, budget_not_found (or invalid), nothing written", async () => {
		const { api, w } = await world();
		const id = uuid();
		const error = await dispatchEnvelope(
			api,
			{
				clientId: id,
				entity: ENVELOPE_UPDATE_ENTITY,
				kind: "update",
				baseVersion: "0",
				payload: { envelopeId: randomUUID(), name: "Ghost" },
			},
			optionsFor(id),
		).catch((e: unknown) => e);
		expect(["budget_invalid", "budget_not_found"]).toContain(
			refusedWith(error).reason,
		);
		expect((await changeRows(w)).length).toBe(0);
	});

	it("the dry run of a re-based edit writes nothing and names the pulled version", async () => {
		const { api, w, version } = await world();
		const v0 = await version();
		await previewEnvelope(
			api,
			{
				entity: ENVELOPE_UPDATE_ENTITY,
				fields: { name: "Eating out" },
				changeId: uuid(),
				envelopeId: w.ids.Dining as string,
				expectedVersion: v0,
			},
			{ signal: new AbortController().signal },
		);
		expect(await version()).toBe(v0);
		expect((await changeRows(w)).length).toBe(0);
	});
});

describe("taking a sent edit back by its change id", () => {
	it("an undo names the latest version the device knows: after a newer edit was undone it is not the edit's own answered version", async () => {
		const { api, bills, rename, regroup, row, version } = await world();
		const v0 = await version();
		const first = uuid();
		const second = uuid();
		const a = await dispatchEnvelope(
			api,
			rename(first, String(v0), "Eating out"),
			optionsFor(first),
		);
		const b = await dispatchEnvelope(
			api,
			regroup(second, a.version as string, bills),
			optionsFor(second),
		);
		expect(b.version).toBe(String(v0 + 2));
		// The newer edit first, with the version the envelope has now.
		const undoSecond = await undoEnvelopeChange(
			api,
			{ changeId: second, expectedVersion: v0 + 2 },
			optionsFor(`${second}-undo-1`),
		);
		expect(undoSecond).toBe(v0 + 3);
		// The first edit's own answered version (v0 + 1) is stale now: refused, nothing written.
		const stale = await undoEnvelopeChange(
			api,
			{ changeId: first, expectedVersion: v0 + 1 },
			optionsFor(`${first}-undo-1`),
		).catch((e: unknown) => e);
		expect(refusedWith(stale)).toEqual({
			status: 409,
			code: "conflict",
			reason: "budget_envelope_changed",
		});
		expect((await row()).name).toBe("Eating out");
		// The version the undo of the newer edit answered is the one to name.
		const undoFirst = await undoEnvelopeChange(
			api,
			{ changeId: first, expectedVersion: undoSecond as number },
			optionsFor(`${first}-undo-2`),
		);
		expect(undoFirst).toBe(v0 + 4);
		expect(await row()).toMatchObject({ name: "Dining", version: v0 + 4 });
	});

	it("an undo with a newer edit on top is refused with its own reason, whatever version it names", async () => {
		const { api, rename, regroup, bills, version } = await world();
		const v0 = await version();
		const first = uuid();
		const second = uuid();
		const a = await dispatchEnvelope(
			api,
			rename(first, String(v0), "Eating out"),
			optionsFor(first),
		);
		await dispatchEnvelope(
			api,
			regroup(second, a.version as string, bills),
			optionsFor(second),
		);
		const error = await undoEnvelopeChange(
			api,
			{ changeId: first, expectedVersion: v0 + 2 },
			optionsFor(`${first}-undo-1`),
		).catch((e: unknown) => e);
		expect(refusedWith(error)).toEqual({
			status: 400,
			code: "bad_request",
			reason: "budget_undo_newer_first",
		});
		expect(await version()).toBe(v0 + 2);
	});

	it("an edit already taken back is a done undo, and the envelope is as it was", async () => {
		const { api, rename, row, version } = await world();
		const v0 = await version();
		const id = uuid();
		const sent = await dispatchEnvelope(
			api,
			rename(id, String(v0), "Eating out"),
			optionsFor(id),
		);
		expect(
			await undoEnvelopeChange(
				api,
				{ changeId: id, expectedVersion: Number(sent.version) },
				optionsFor(`${id}-undo-1`),
			),
		).toBe(v0 + 2);
		// A lost answer retried under the next generation's key.
		expect(
			await undoEnvelopeChange(
				api,
				{ changeId: id, expectedVersion: Number(sent.version) },
				optionsFor(`${id}-undo-2`),
			),
		).toBeNull();
		expect(await row()).toMatchObject({ name: "Dining", version: v0 + 2 });
	});
});
