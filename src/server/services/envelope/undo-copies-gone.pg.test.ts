/**
 * The app's own one-step undos when an id in their stored copy is gone. Such a
 * copy holds on to no row (protection/row-ids.ts, `undoCopy`), so the undo of a
 * Keep on a protected phone may have taken that row out. Each undo then refuses
 * and changes nothing, or passes over the id where there is nothing left to
 * take back.
 */
import { randomUUID } from "node:crypto";
import { budgetMonthOf, isoDateIn } from "@retrospend/domain/envelope/months";
import { describe, expect, it } from "vitest";
import { forUser } from "~/server/services/preview";
import { adminDb, fixtureDb } from "~/test/pg-harness";
import type { Prisma } from "~prisma";
import { augustBook } from "./__tests__/pg-fixture";
import { revertLimitMutation, revertStyleMutation } from "./book.mutation";
import { undoChangeMutation, updateEnvelopeMutation } from "./crud.mutation";
import { revertPayoffPlan } from "./debt.service";

const GONE = "gone-since";
const current = budgetMonthOf(isoDateIn(new Date(), "UTC"), [
	{ fromMonth: 0, startDay: 1 },
]);
const TARGET = {
	targetAmount: "200",
	targetMode: "SET_ASIDE",
	targetCadence: "MONTH",
	targetMonthlyAmount: null,
	targetCurrency: null,
	targetDueDate: null,
	targetRepeat: null,
	targetStartMonth: null,
	targetTemplateId: null,
	targetLiabilityId: null,
	kind: "MONTHLY",
};

async function budget() {
	const b = await augustBook();
	const envelope = () =>
		adminDb.envelope.findUniqueOrThrow({ where: { id: b.diningEnv } });
	const book = () =>
		adminDb.budgetBook.findUniqueOrThrow({ where: { id: b.bookId } });
	const movements = () =>
		adminDb.budgetMovement.count({ where: { bookId: b.bookId } });
	return { ...b, as: forUser(b.user.id), envelope, book, movements };
}

describe("a stored undo copy that names a row that is gone", () => {
	/** Dining as a limit of 250 left it, with the copy its undo reads. */
	async function limited(over: object, more: object = {}) {
		const b = await budget();
		await adminDb.budgetBook.update({
			where: { id: b.bookId },
			data: { style: "LIMITS", fundingSource: "TARGETS" },
		});
		const limitUndo = {
			previousTarget: { ...TARGET, ...over },
			leftover: null,
			month: current,
			scope: "FROM_NOW_ON",
			movementId: null,
			...more,
		} as Prisma.InputJsonObject;
		await adminDb.envelope.update({
			where: { id: b.diningEnv },
			data: { targetAmount: 250, leftoverRule: "CARRY", limitUndo },
		});
		const input = { id: randomUUID(), envelopeId: b.diningEnv };
		return { ...b, revert: () => b.as.apply(revertLimitMutation, input) };
	}

	it("a limit: its movement is gone, so there is no money to take back and the target goes back", async () => {
		const b = await limited({}, { movementId: GONE });
		const { value } = await b.revert();
		expect(value.movements).toEqual([]);
		expect((await b.envelope()).targetAmount?.toFixed()).toBe("200");
	});

	it("a limit: the recurring expense or the debt the old target followed is gone, so it is refused", async () => {
		for (const column of ["targetTemplateId", "targetLiabilityId"]) {
			const b = await limited({ [column]: GONE });
			const before = [await b.envelope(), await b.movements()];
			await expect(b.revert(), column).rejects.toMatchObject({
				code: "INVALID",
			});
			expect([await b.envelope(), await b.movements()]).toEqual(before);
		}
	});

	it("a limit: the envelope the leftovers went to is gone, so the leftover rule stays as it is", async () => {
		const leftover = { rule: "SWEEP", sweepToId: GONE };
		const b = await limited({}, { leftover });
		await b.revert();
		expect(await b.envelope()).toMatchObject({
			leftoverRule: "CARRY",
			leftoverSweepToId: null,
		});
	});

	it("a payoff plan: the old plan's envelope is gone, so it is refused; a debt of the old order is passed over", async () => {
		const b = await budget();
		const plan = {
			strategy: "SNOWBALL",
			extraMonthly: "10",
			customOrder: [GONE],
			envelopeId: GONE as string | null,
		};
		const { id } = await adminDb.payoffPlan.create({
			data: {
				id: randomUUID(),
				bookId: b.bookId,
				strategy: "AVALANCHE",
				extraMonthly: 25,
				undo: { plan, target: null },
			},
		});
		const now = () => adminDb.payoffPlan.findUniqueOrThrow({ where: { id } });
		const revert = () =>
			fixtureDb.$transaction((tx) => revertPayoffPlan(tx, b.user.id));
		const before = await now();
		await expect(revert()).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(await now()).toEqual(before);
		await adminDb.payoffPlan.update({
			where: { id },
			data: { undo: { plan: { ...plan, envelopeId: null }, target: null } },
		});
		await revert();
		expect(await now()).toMatchObject({ strategy: "SNOWBALL", undo: null });
	});

	it("a style: an envelope of the old rules, or the adjustment, is gone, so it is refused", async () => {
		const previous = {
			style: "FLEX",
			fundingSource: "INCOME",
			planFundFrom: null,
			startingMoneyConfirmedAt: null,
		};
		const rules = [{ envelopeId: GONE, rule: "CARRY" }];
		for (const styleUndo of [
			{ previous: { ...previous, rules }, adjustmentId: null },
			{ previous: { ...previous, rules: [] }, adjustmentId: GONE },
		]) {
			const b = await budget();
			await adminDb.budgetBook.update({
				where: { id: b.bookId },
				data: { styleUndo },
			});
			const { style } = await b.book();
			await expect(b.as.apply(revertStyleMutation, {})).rejects.toMatchObject({
				code: "NOT_FOUND",
			});
			expect(await b.book()).toMatchObject({ style, styleUndo });
		}
	});

	it("an edit in the log: its envelope is gone, so it is refused", async () => {
		const b = await budget();
		const id = randomUUID();
		const extra = await adminDb.envelope.create({
			data: { id: randomUUID(), bookId: b.bookId, name: "Extra", sortOrder: 9 },
		});
		await b.as.apply(updateEnvelopeMutation, {
			id,
			envelopeId: extra.id,
			name: "More",
		});
		await adminDb.envelope.delete({ where: { id: extra.id } });
		await expect(b.as.apply(undoChangeMutation, { id })).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		const log = await adminDb.envelopeChange.findUniqueOrThrow({
			where: { id },
		});
		expect(log.undoneAt).toBeNull();
	});
});
