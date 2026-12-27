/**
 * What a closed month keeps of the projects in it. The figures are worked out
 * by hand in __tests__/bariloche.ts and beside each case.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { userTransaction } from "~/server/db-tx";
import { adminDb } from "~/test/pg-harness";
import {
	bariloche,
	book,
	closes,
	cost,
	KEPT,
	months,
	project,
	type World,
} from "./__tests__/bariloche";
import { hasBareClose } from "./bare-close.sql";
import { getMonth } from "./read.service";

afterEach(() => vi.useRealTimers());

const projectsOf = async (w: World) => (await closes(w)).map((c) => c.projects);
const strip = (w: World) =>
	adminDb.$executeRaw`UPDATE month_close SET summary = summary - 'projects' WHERE "bookId" = ${w.bookId}`;

describe("a close and the projects in its month", () => {
	it("keeps where each counted, and says so when there was none", async () => {
		const w = await bariloche();
		expect(await projectsOf(w)).toEqual([{ [w.project]: w.viaje }, {}, {}]);
		expect(await months(w)).toEqual(book(KEPT, [130_000, 100_000, 0, 600_000]));
	});

	it("from before it kept that is filled in by the first read, and no figure moves", async () => {
		const w = await bariloche();
		await strip(w);
		const [bare, before] = [await closes(w), await months(w)];
		expect(bare.map((c) => c.projects)).toEqual([
			undefined,
			undefined,
			undefined,
		]);
		await getMonth(w.userId);
		expect(await projectsOf(w)).toEqual([{ [w.project]: w.viaje }, {}, {}]);
		expect(await months(w)).toEqual(before);
		for (const c of await closes(w))
			expect(c).toMatchObject({ revision: 1, recalc: null });
	});

	it("that says it is not looked for again: the next read takes no lock", async () => {
		const w = await bariloche();
		const bare = () =>
			userTransaction(adminDb, w.userId, (tx) => hasBareClose(tx, w.bookId));
		expect(await bare()).toBe(false);
		await strip(w);
		expect(await bare()).toBe(true);
	});

	it("counts a late cost where the project counted, and one of a project new to the month where that counts now", async () => {
		const w = await bariloche();
		// Bariloche by category from here on; the closes say Viaje.
		await adminDb.projectParticipant.updateMany({
			where: { projectId: w.project, participantId: w.userId },
			data: { budgetRouting: "CATEGORY", budgetEnvelopeId: null },
		});
		const other = await project(w, w.otros);
		await cost(w, w.project, 30_000, "2026-09-20");
		await cost(w, other, 10_000, "2026-09-21");
		await getMonth(w.userId);
		// September: Viaje 180,000 - 30,000; Otros -10,000, which October's To
		// assign pays. December: Bariloche's 50,000 is Comida's now.
		expect(await months(w)).toEqual({
			202609: [150_000, 100_000, -10_000, 600_000],
			202610: [150_000, 100_000, 0, 590_000],
			202611: [150_000, 100_000, 0, 590_000],
			202612: [150_000, 50_000, 0, 590_000],
		});
		expect(await projectsOf(w)).toEqual([
			{ [w.project]: w.viaje, [other]: w.otros },
			{},
			{},
		]);
		const [september] = await closes(w);
		expect(september).toMatchObject({
			revision: 2,
			left: { [w.viaje]: 150_000, [w.comida]: 100_000, [w.otros]: -10_000 },
		});
	});

	it("of an envelope that is gone counts by category, from the start and from a checkpoint alike", async () => {
		const w = await bariloche();
		await adminDb.$executeRaw`
			UPDATE month_close SET summary = jsonb_set(summary, ARRAY['projects', ${w.project}], '"gone"')
			WHERE "bookId" = ${w.bookId} AND month = 202609`;
		await getMonth(w.userId);
		await getMonth(w.userId);
		// September: Viaje 300,000, Comida 100,000 - 120,000 = -20,000, which
		// October's To assign pays. December: 50,000 in Viaje, as today says.
		expect(await months(w)).toEqual({
			202609: [300_000, -20_000, 0, 600_000],
			202610: [300_000, 0, 0, 580_000],
			202611: [300_000, 0, 0, 580_000],
			202612: [250_000, 0, 0, 580_000],
		});
	});
});
