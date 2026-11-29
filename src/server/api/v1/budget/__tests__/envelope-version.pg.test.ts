/**
 * M7 tranche 2 PR1: the envelope version through the edits, over v1 and tRPC.
 * The column and its trigger are held by src/test/migrations/
 * envelope-version.pg.test.ts; this file holds what the services do with
 * them: a name that is present is a rename and moves the version once by SQL,
 * a stale `expectedVersion` is refused with budget_envelope_changed and
 * writes nothing, the undo guard reads only SET_TARGET and UPDATE.
 *
 * World: the movement files' ARS book (Rent 0, Dining 1, Spending 2, every
 * envelope version 0 at setup, clock Nov 14). Hand-derived steps: a rename is
 * one step; a regroup is one step; a rename and a regroup in one request are
 * one step (the rename's SQL increment is OLD + 1 and the trigger does not
 * add a second); a target write that changes a column is one step.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
	archiveEnvelopeMutation,
	mergeEnvelopesMutation,
} from "~/server/services/envelope/crud.mutation";
import { forUser } from "~/server/services/preview";
import { adminDb, fixtureDb } from "~/test/pg-harness";
import { Prisma } from "~prisma";
import {
	changeRows,
	type EditOutcome,
	type EditWire,
	envelopeRow,
	ok,
	refused,
	trpcEditWire,
	v1EditWire,
} from "./edit-characterization-fixture";
import { mobileFrom, uuid } from "./fixtures";
import { arsWorld, installRates } from "./movement-characterization-fixture";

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

let n = 0;
async function setup(kind: "v1" | "trpc") {
	const w = await arsWorld();
	const wire: EditWire =
		kind === "v1"
			? v1EditWire(w, mobileFrom(`203.0.113.${160 + (n++ % 40)}`))
			: trpcEditWire(w);
	const groups = await adminDb.envelopeGroup.findMany({
		where: { bookId: w.bookId },
	});
	const group = (name: string) =>
		groups.find((g) => g.name === name)?.id as string;
	return { w, wire, bills: group("Bills"), spending: group("Spending") };
}

/** The reason a refusal carries, on either wire. */
function reasonOf(o: EditOutcome) {
	const r = refused(o);
	const formatted = r.body.formatted as
		| { data: { problem: string } }
		| undefined;
	return formatted ? formatted.data.problem : String(r.body.reason);
}

const rename = (
	envelopeId: string,
	name: string,
	expectedVersion?: number,
) => ({
	id: uuid(),
	envelopeId,
	name,
	...(expectedVersion === undefined ? {} : { expectedVersion }),
});

const bill = (envelopeId: string, expectedVersion?: number) => ({
	id: uuid(),
	envelopeId,
	kind: "BILL" as const,
	target: {
		kind: "BILL" as const,
		amountMinor: 1_200_000,
		dueDate: "2026-12-20",
		repeat: "MONTHLY" as const,
	},
	...(expectedVersion === undefined ? {} : { expectedVersion }),
});

describe.each(["v1", "trpc"] as const)(
	"the version through edits over %s",
	(kind) => {
		it("a rename moves the version once and the answer carries it; the preview says the same", async () => {
			const { w, wire } = await setup(kind);
			const dining = w.ids.Dining as string;
			expect((await envelopeRow(w, "Dining")).version).toBe(0);
			const i = rename(dining, "Eating out");
			const preview = await wire.previewUpdateEnvelope(i);
			const done = ok(await wire.updateEnvelope(i));
			expect(done.result.version).toBe(1);
			expect(preview.version).toBe(1);
			expect((await envelopeRow(w, "Dining")).version).toBe(1);
			// The preview wrote nothing: the first real write was the one that made version 1.
			expect(await changeRows(w)).toHaveLength(1);
		});

		it("a name that is present is a rename even when it equals the stored one: one step, previousName kept", async () => {
			const { w, wire } = await setup(kind);
			const done = ok(
				await wire.updateEnvelope(rename(w.ids.Dining as string, "Dining")),
			);
			expect(done.result).toMatchObject({
				renamed: { from: "Dining", to: "Dining" },
				version: 1,
			});
			expect((await changeRows(w))[0]?.previousName).toBe("Dining");
		});

		it("a rename and a regroup in one request are one step, and a regroup alone is one step", async () => {
			const { w, wire, bills } = await setup(kind);
			const dining = w.ids.Dining as string;
			const both = ok(
				await wire.updateEnvelope({
					...rename(dining, "Eating out"),
					groupId: bills,
				}),
			);
			expect(both.result.version).toBe(1);
			const alone = ok(
				await wire.updateEnvelope({
					id: uuid(),
					envelopeId: w.ids.Rent as string,
					groupId: null,
				}),
			);
			expect(alone.result.version).toBe(1);
			expect((await envelopeRow(w, "Rent")).version).toBe(1);
		});

		it("an edit that changes only categories leaves the version where it is", async () => {
			const { w, wire } = await setup(kind);
			const cats = await adminDb.envelopeCategory.findMany({
				where: { envelopeId: w.ids.Dining as string },
			});
			const done = ok(
				await wire.updateEnvelope({
					id: uuid(),
					envelopeId: w.ids.Dining as string,
					categoryIds: cats.map((c) => c.categoryId),
				}),
			);
			expect(done.result.version).toBe(0);
		});

		it("a target write moves the version once and answers it", async () => {
			const { w, wire } = await setup(kind);
			const i = bill(w.ids.Rent as string);
			const preview = await wire.previewSetTarget(i);
			const done = ok(await wire.setTarget(i));
			expect(done.result.version).toBe(1);
			expect(preview.version).toBe(1);
			expect((await envelopeRow(w, "Rent")).version).toBe(1);
		});

		it("a stale expectedVersion on setTarget is 409 budget_envelope_changed and writes nothing; the current one goes ahead", async () => {
			const { w, wire } = await setup(kind);
			const rent = w.ids.Rent as string;
			ok(await wire.updateEnvelope(rename(rent, "Housing")));
			// The device read version 0; the rename made it 1.
			const stale = await wire.setTarget(bill(rent, 0));
			expect(refused(stale).status).toBe(409);
			expect(reasonOf(stale)).toBe("budget_envelope_changed");
			expect(await envelopeRow(w, "Rent")).toMatchObject({
				kind: "MONTHLY",
				name: "Housing",
				version: 1,
			});
			expect(await changeRows(w)).toHaveLength(1);
			const fresh = ok(await wire.setTarget(bill(rent, 1)));
			expect(fresh.result.version).toBe(2);
		});

		it("a stale expectedVersion on updateEnvelope is refused whatever it changes: a rename, a regroup, or categories only", async () => {
			const { w, wire, bills } = await setup(kind);
			const dining = w.ids.Dining as string;
			ok(await wire.setTarget(bill(w.ids.Rent as string)));
			ok(await wire.updateEnvelope(rename(dining, "Eating out")));
			const before = await adminDb.envelopeCategory.findMany({
				where: { envelopeId: dining },
				orderBy: { categoryId: "asc" },
			});
			const attempts = [
				{ name: "Cafe" },
				{ groupId: bills },
				{ categoryIds: [] as string[] },
			];
			for (const change of attempts) {
				const stale = await wire.updateEnvelope({
					id: uuid(),
					envelopeId: dining,
					expectedVersion: 0,
					...change,
				});
				expect(refused(stale).status, JSON.stringify(change)).toBe(409);
				expect(reasonOf(stale)).toBe("budget_envelope_changed");
			}
			expect(await envelopeRow(w, "Dining")).toMatchObject({
				name: "Eating out",
				version: 1,
			});
			expect(
				await adminDb.envelopeCategory.findMany({
					where: { envelopeId: dining },
					orderBy: { categoryId: "asc" },
				}),
			).toEqual(before);
			// Two change rows only: the target edit and the first rename.
			expect(await changeRows(w)).toHaveLength(2);
			const fresh = ok(
				await wire.updateEnvelope({
					id: uuid(),
					envelopeId: dining,
					expectedVersion: 1,
					name: "Cafe",
				}),
			);
			expect(fresh.result.version).toBe(2);
		});

		it("an envelope that is gone is 404 not found, whatever version is named (there is nothing to read again)", async () => {
			const { w, wire } = await setup(kind);
			const spare = await adminDb.envelope.create({
				data: {
					bookId: w.bookId,
					name: "Spare",
					sortOrder: 9,
					leftoverRule: "CARRY",
				},
			});
			await adminDb.envelope.delete({ where: { id: spare.id } });
			const gone = await wire.setTarget(bill(spare.id, 0));
			expect(refused(gone).status).toBe(404);
		});

		it("a write whose version is stale is a 409 even when the state it read would have refused it: archived, Wealth-linked or regrouped since the read", async () => {
			const { w, wire } = await setup(kind);
			const cash = await fixtureDb.assetAccount.create({
				data: {
					userId: w.userId,
					name: "Cash",
					type: "CASH",
					currency: "ARS",
					balance: new Prisma.Decimal("10"),
				},
			});
			const dining = w.ids.Dining as string;
			const rent = w.ids.Rent as string;
			// Read at version 0; then the web archives Dining and links Rent to a Wealth account (each moves the version).
			await adminDb.envelope.update({
				where: { id: dining },
				data: { archivedAt: new Date() },
			});
			await adminDb.envelope.update({
				where: { id: rent },
				data: { wealthAccountId: cash.id },
			});
			// Without a version the same writes are the permanent refusals they always were.
			expect(refused(await wire.setTarget(bill(dining))).status).toBe(400);
			expect(refused(await wire.setTarget(bill(rent))).status).toBe(400);
			for (const [id, change] of [
				[dining, bill(dining, 0)],
				[rent, bill(rent, 0)],
			] as const) {
				const stale = await wire.setTarget(change);
				expect(refused(stale).status, id).toBe(409);
				expect(reasonOf(stale)).toBe("budget_envelope_changed");
			}
			// The same for an update: archived.
			const upd = await wire.updateEnvelope(rename(dining, "Cafe", 0));
			expect(refused(upd).status).toBe(409);
			expect(reasonOf(upd)).toBe("budget_envelope_changed");
			// A group deleted since the read: the edit names the group the envelope was in.
			const spendingGroup = (await envelopeRow(w, "Spending"))
				.groupId as string;
			await adminDb.envelopeGroup.delete({ where: { id: spendingGroup } });
			const spend = w.ids.Spending as string;
			const regroup = await wire.updateEnvelope({
				id: uuid(),
				envelopeId: spend,
				groupId: spendingGroup,
				expectedVersion: 0,
			});
			expect(refused(regroup).status).toBe(409);
			expect(reasonOf(regroup)).toBe("budget_envelope_changed");
			expect(
				refused(
					await wire.updateEnvelope({
						id: uuid(),
						envelopeId: spend,
						groupId: spendingGroup,
					}),
				).status,
			).toBe(404);
			expect(await changeRows(w)).toHaveLength(0);
		});

		it("a matching expectedVersion does not bypass the state checks: an archived envelope is still 400 budget_invalid", async () => {
			const { w, wire } = await setup(kind);
			const dining = w.ids.Dining as string;
			// Archived by the web: version 1. The device read it after that, so its version matches.
			await adminDb.envelope.update({
				where: { id: dining },
				data: { archivedAt: new Date() },
			});
			expect((await envelopeRow(w, "Dining")).version).toBe(1);
			for (const out of [
				await wire.setTarget(bill(dining, 1)),
				await wire.updateEnvelope(rename(dining, "Cafe", 1)),
			]) {
				expect(refused(out).status).toBe(400);
				expect(reasonOf(out)).toBe("budget_invalid");
			}
			expect(await changeRows(w)).toHaveLength(0);
		});

		it("a retry of an edit that already landed answers ID_REUSED, not envelope_changed: the id is checked first", async () => {
			const { w, wire } = await setup(kind);
			const i = rename(w.ids.Dining as string, "Eating out", 0);
			ok(await wire.updateEnvelope(i));
			const again = await wire.updateEnvelope(i);
			expect(reasonOf(again)).toBe("budget_id_reused");
		});

		it("the preview of a stale write is refused too", async () => {
			const { w, wire } = await setup(kind);
			const rent = w.ids.Rent as string;
			ok(await wire.updateEnvelope(rename(rent, "Housing")));
			await expect(wire.previewSetTarget(bill(rent, 0))).rejects.toThrow();
			await expect(
				wire.previewUpdateEnvelope(rename(rent, "Home", 0)),
			).rejects.toThrow();
		});

		it("an undo of a rename moves the version once more and answers it", async () => {
			const { w, wire } = await setup(kind);
			const i = rename(w.ids.Dining as string, "Eating out");
			ok(await wire.updateEnvelope(i));
			const done = ok(await wire.undoChange({ id: i.id, expectedVersion: 1 }));
			expect(done.result.version).toBe(2);
			expect(await envelopeRow(w, "Dining")).toMatchObject({
				name: "Dining",
				version: 2,
			});
		});

		it("an undo with the version it read: a stale one is refused for a target and an update, and nothing is undone", async () => {
			const { w, wire } = await setup(kind);
			const target = bill(w.ids.Rent as string);
			ok(await wire.setTarget(target));
			const edit = rename(w.ids.Dining as string, "Eating out");
			ok(await wire.updateEnvelope(edit));
			for (const [id, stale] of [
				[target.id, 0],
				[edit.id, 0],
			] as const) {
				const out = await wire.undoChange({ id, expectedVersion: stale });
				expect(refused(out).status).toBe(409);
				expect(reasonOf(out)).toBe("budget_envelope_changed");
			}
			expect((await changeRows(w)).map((r) => r.undoneAt)).toEqual([
				null,
				null,
			]);
			expect(await envelopeRow(w, "Rent")).toMatchObject({ kind: "BILL" });
			expect(await envelopeRow(w, "Dining")).toMatchObject({
				name: "Eating out",
			});
		});

		it("the newer-first refusal comes before the version check: a newer edit is the reason, whatever version was named", async () => {
			const { w, wire } = await setup(kind);
			const first = rename(w.ids.Dining as string, "Eating out");
			ok(await wire.updateEnvelope(first));
			ok(await wire.updateEnvelope(rename(w.ids.Dining as string, "Cafe")));
			const out = await wire.undoChange({ id: first.id, expectedVersion: 0 });
			expect(refused(out).status).toBe(400);
			expect(reasonOf(out)).toBe("budget_undo_newer_first");
		});

		it("the guard is read only for a target and an update: a combine and an archive undo ignore a version", async () => {
			const { w } = await setup(kind);
			const wire =
				kind === "v1"
					? v1EditWire(w, mobileFrom(`203.0.113.${210 + (n++ % 30)}`))
					: trpcEditWire(w);
			const merge = {
				id: uuid(),
				intoId: w.ids.Spending as string,
				fromIds: [w.ids.Dining as string],
			};
			await forUser(w.userId).apply(mergeEnvelopesMutation, merge);
			// 999 is no version anything has: honored, it would be refused.
			ok(await wire.undoChange({ id: merge.id, expectedVersion: 999 }));
			const archive = { id: uuid(), envelopeId: w.ids.Rent as string };
			await forUser(w.userId).apply(archiveEnvelopeMutation, archive);
			expect((await envelopeRow(w, "Rent")).archivedAt).not.toBeNull();
			ok(await wire.undoChange({ id: archive.id, expectedVersion: 999 }));
			expect((await envelopeRow(w, "Rent")).archivedAt).toBeNull();
		});

		it("a combine with a name is a rename: the stayer's version moves once, and so does its undo", async () => {
			const { w, wire, spending } = await setup(kind);
			// A source with no target, so the stayer's target is not rewritten and only the rename can move its version.
			const spare = await fixtureDb.envelope.create({
				data: {
					bookId: w.bookId,
					groupId: spending,
					name: "Spare",
					sortOrder: 9,
					kind: "NONE",
					leftoverRule: "CARRY",
				},
			});
			const merge = {
				id: uuid(),
				intoId: w.ids.Spending as string,
				fromIds: [spare.id],
				name: "Everything",
			};
			expect((await envelopeRow(w, "Spending")).version).toBe(0);
			await forUser(w.userId).apply(mergeEnvelopesMutation, merge);
			expect((await envelopeRow(w, "Spending")).version).toBe(1);
			const undone = ok(await wire.undoChange({ id: merge.id }));
			expect(undone.result.version).toBe(2);
			expect(await envelopeRow(w, "Spending")).toMatchObject({
				name: "Spending",
				version: 2,
			});
		});
	},
);
