/**
 * billingPeriod.settlePeriod on real Postgres, through the web's own
 * procedures: a period settles only when nobody owes anything and everybody
 * accepted their share, and settling locks its expenses and no others.
 *
 * Ana and Ben share a flat in ARS. Each rule is reached alone: where a share is
 * refused or waits, nothing is owed, and where money is owed, all is accepted.
 */
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { billingPeriodRouter } from "~/server/api/routers/billingPeriod";
import { settlementRouter } from "~/server/api/routers/settlement";
import { sharedTransactionRouter } from "~/server/api/routers/shared-transaction";
import { verificationRouter } from "~/server/api/routers/verification";
import { createCallerFactory } from "~/server/api/trpc";
import {
	addMember,
	callerFor,
	contextOf,
	namedUser,
	type TestUser,
} from "~/server/services/project/__tests__/trip-fixture";
import { adminDb } from "~/test/pg-harness";

vi.mock("~/server/mailer", () => ({ sendEmail: vi.fn(async () => {}) }));

const periodsOf = (u: TestUser) =>
	createCallerFactory(billingPeriodRouter)(contextOf(u.user));
const sharedOf = (u: TestUser) =>
	createCallerFactory(sharedTransactionRouter)(contextOf(u.user));
const paymentsOf = (u: TestUser) =>
	createCallerFactory(settlementRouter)(contextOf(u.user));
const sharesOf = (u: TestUser) =>
	createCallerFactory(verificationRouter)(contextOf(u.user));

const ref = (u: TestUser) => ({
	participantType: "user" as const,
	participantId: u.user.id,
});

describe("settling a billing period", () => {
	let ana: TestUser;
	let ben: TestUser;
	let projectId: string;
	let periodId: string;

	beforeEach(async () => {
		ana = await namedUser("Ana");
		ben = await namedUser("Ben");
		const project = await callerFor(ana.user).create({
			name: `Depto ${randomUUID().slice(0, 6)}`,
			primaryCurrency: "ARS",
			billingCycleLength: "MONTHLY",
		});
		projectId = project.id;
		await addMember(projectId, "user", ben.user.id, "CONTRIBUTOR");
		periodId = (await period("OPEN")).id;
	});

	const period = (status: "OPEN" | "CLOSING" | "SETTLED") =>
		adminDb.billingPeriod.findFirstOrThrow({ where: { projectId, status } });

	/** `payer` pays `amount` ARS, split in two equal shares. */
	const pays = async (payer: TestUser, amount: number) => {
		const { transaction } = await sharedOf(payer).create({
			amount,
			currency: "ARS",
			description: "Bill",
			date: new Date("2026-10-06T12:00:00Z"),
			paidBy: ref(payer),
			splitWith: [ref(ana), ref(ben)],
			splitMode: "EQUAL",
			projectId,
		});
		return transaction.id;
	};
	const answersByHand = () =>
		adminDb.project.update({
			where: { id: projectId },
			data: { autoAcceptSplits: false },
		});
	const close = () => periodsOf(ana).closeCurrent({ projectId });
	const settle = () => periodsOf(ana).settlePeriod({ projectId, periodId });
	const stateOf = async () => {
		const [now, expenses] = await Promise.all([
			adminDb.billingPeriod.findUniqueOrThrow({ where: { id: periodId } }),
			adminDb.sharedTransaction.findMany({
				where: { billingPeriodId: periodId },
				select: { isLocked: true },
			}),
		]);
		return {
			status: now.status,
			settled: now.settledAt !== null,
			locked: expenses.map((e) => e.isLocked),
		};
	};
	const untouched = { status: "CLOSING", settled: false, locked: [false] };

	it("is refused while Ben owes ARS 500 of 1,000, and names the debt", async () => {
		await pays(ana, 1000);
		await close();
		await expect(settle()).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: expect.stringContaining(
				"ARS 500.00 from Ben to Ana is still outstanding",
			),
		});
		expect(await stateOf()).toEqual(untouched);
	});

	it("is refused while a share is refused, though nobody owes anything", async () => {
		await answersByHand();
		const id = await pays(ana, 1000);
		// A refused share is Ana's own cost: the two are even.
		await sharesOf(ben).answer.save({ txnId: id, answer: "reject" });
		await close();
		await expect(settle()).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: expect.stringContaining("1 participant still needs to verify"),
		});
		expect(await stateOf()).toEqual(untouched);
	});

	it("is refused while a share waits for an answer, though it is paid", async () => {
		await answersByHand();
		await pays(ana, 1000);
		await paymentsOf(ben).paymentRecord({
			person: ref(ana),
			direction: "outgoing",
			currency: "ARS",
			amount: "500",
		});
		await close();
		await expect(settle()).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: expect.stringContaining("1 participant still needs to verify"),
		});
		expect(await stateOf()).toEqual(untouched);
	});

	it("settles when all is even, and locks its own expenses and no others", async () => {
		// 500 owed each way: even with no payment, so no payment locks anything.
		const hers = await pays(ana, 1000);
		await pays(ben, 1000);
		await close();
		const later = await pays(ana, 400);
		await settle();

		expect(await stateOf()).toEqual({
			status: "SETTLED",
			settled: true,
			locked: [true, true],
		});
		await expect(
			sharedOf(ana).update({ id: hers, description: "Changed" }),
		).rejects.toThrow("Settled transactions cannot be modified");
		await expect(sharedOf(ana).delete({ id: hers })).rejects.toThrow(
			"Settled transactions cannot be modified",
		);
		await sharedOf(ana).update({ id: later, description: "Still open" });
		expect(
			await adminDb.sharedTransaction.findUniqueOrThrow({
				where: { id: later },
				select: { isLocked: true, billingPeriodId: true },
			}),
		).toEqual({ isLocked: false, billingPeriodId: (await period("OPEN")).id });
	});

	it("counts a payment that still waits for the other side", async () => {
		await pays(ana, 1000);
		await paymentsOf(ben).paymentRecord({
			person: ref(ana),
			direction: "outgoing",
			currency: "ARS",
			amount: "500",
		});
		expect(
			await adminDb.settlement.findMany({
				where: { projectId },
				select: { status: true },
			}),
		).toEqual([{ status: "PROPOSED" }]);
		await close();
		await settle();
		expect(await stateOf()).toEqual({
			status: "SETTLED",
			settled: true,
			locked: [true],
		});
	});
});
