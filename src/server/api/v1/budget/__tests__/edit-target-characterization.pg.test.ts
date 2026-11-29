/**
 * M7 tranche 2 PR0: setTarget as it behaves today, over v1
 * (POST /budget/envelopes/{id}/target) and tRPC (envelope.setTarget). Tests
 * only; no production behavior changes here.
 *
 * World: the movement files' ARS book without the Dining spending (calm), so
 * every figure is the target's alone. Book month 202611 (Nov 5 to Dec 4),
 * clock Nov 14. Rent (Bills group) starts Monthly 500.00 set aside (50_000);
 * Dining (Spending group) Monthly 200.00 refill (20_000); starting money
 * 1,000,000.00 is all Not planned yet, nothing assigned.
 *
 * By hand, this month's need of a Bills envelope is what "Bills: X still
 * needed" (billsShort) sums, whatever its kind:
 *   Monthly set aside 50_000, assigned 0:            need 50_000
 *   Bill 12,000.00 due Dec 20 (month 202612):        2 months left (Nov, Dec),
 *                                                    ceil(1_200_000 / 2) = 600_000
 *   Bill following a 3,000.00 monthly template, next due Dec 20:
 *                                                    ceil(300_000 / 2) = 150_000
 *   Bill following a card minimum 5,000.00, due day 20, today Nov 14, so the
 *   cycle's due is Nov 20 (month 202611): 1 month left, need 500_000
 *   Savings 50,000.00 by Apr 20 2027 (month 202704): Nov to Apr is 6 months,
 *                                                    ceil(5_000_000 / 6) = 833_334
 *   No target:                                       need 0
 * With Left 0 and Not planned yet above 0, a Bills need above 0 reads
 * BILLS_SHORT; with none the verdict is USED_UP.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { SetTargetInput } from "~/lib/schemas/envelope-crud";
import { adminDb, fixtureDb } from "~/test/pg-harness";
import { Prisma } from "~prisma";
import {
	changeRows,
	type EditWire,
	envelopeRow,
	monthView,
	ok,
	refused,
	rowOf,
	says,
	trpcEditWire,
	v1EditWire,
} from "./edit-characterization-fixture";
import { mobileFrom, uuid } from "./fixtures";
import {
	arsWorld,
	installRates,
	type World,
} from "./movement-characterization-fixture";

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

const ars = (minor: number) => ({ minor, currency: "ARS" });

/** A stored target as setTarget answers it: unset columns are null, the mode and cadence defaults stay. */
const snap = (o: Record<string, unknown> = {}) => ({
	kind: "NONE",
	targetAmount: null,
	targetCurrency: null,
	targetMode: "REFILL",
	targetCadence: "MONTH",
	targetMonthlyAmount: null,
	targetDueDate: null,
	targetRepeat: null,
	targetTemplateId: null,
	targetLiabilityId: null,
	targetStartMonth: null,
	...o,
});

const RENT_AT_SETUP = snap({
	kind: "MONTHLY",
	targetAmount: "500",
	targetMode: "SET_ASIDE",
	targetStartMonth: 202611,
});

let n = 0;
async function setup(
	kind: "v1" | "trpc",
	o: Parameters<typeof arsWorld>[0] = {},
) {
	const w = await arsWorld({ spend: false, ...o });
	const wire: EditWire =
		kind === "v1"
			? v1EditWire(w, mobileFrom(`203.0.113.${10 + (n++ % 40)}`))
			: trpcEditWire(w);
	return { w, wire };
}

const input = (
	w: World,
	envelope: string,
	kind: SetTargetInput["kind"],
	target: SetTargetInput["target"],
): SetTargetInput => ({
	id: uuid(),
	envelopeId: w.ids[envelope] as string,
	kind,
	target,
});

/** The month's bills line and verdict, which a target moves. */
async function bills(w: World) {
	const m = await monthView(w);
	return {
		billsShort: m.leftToSpend.billsShort.minor,
		verdict: { state: m.verdict.state, billsShort: m.verdict.billsShort },
	};
}

describe.each(["v1", "trpc"] as const)("setTarget over %s", (kind) => {
	it("walks Rent through every target kind: answer, stored columns, bills need and verdict", async () => {
		const { w, wire } = await setup(kind);
		const rent = w.ids.Rent as string;
		await adminDb.envelope.update({
			where: { id: rent },
			data: { leftoverRule: "SWEEP", leftoverSweepToId: w.ids.Dining },
		});
		expect(await bills(w)).toEqual({
			billsShort: 50_000,
			verdict: { state: "BILLS_SHORT", billsShort: ars(50_000) },
		});

		// 1. A bill with its own amount and date.
		const bill = input(w, "Rent", "BILL", {
			kind: "BILL",
			amountMinor: 1_200_000,
			dueDate: "2026-12-20",
			repeat: "MONTHLY",
		});
		const preview = await wire.previewSetTarget(bill);
		const first = ok(await wire.setTarget(bill));
		expect(first.result).toEqual(preview);
		const BILL = snap({
			kind: "BILL",
			targetAmount: "12000",
			targetDueDate: "2026-12-20",
			targetRepeat: "MONTHLY",
			targetStartMonth: 202611,
		});
		expect(first.result).toEqual({
			changeId: bill.id,
			envelopeId: rent,
			target: BILL,
			previous: RENT_AT_SETUP,
			typed: ars(1_200_000),
			inBook: ars(1_200_000),
			incomplete: false,
			version: 2,
		});
		expect(
			await monthView(w).then((m) => rowOf(m, rent)?.target),
		).toMatchObject({
			kind: "BILL",
			amount: ars(1_200_000),
			need: ars(600_000),
			dueDate: "2026-12-20",
			monthsLeft: 2,
			perMonth: ars(600_000),
			paid: false,
		});
		expect(await bills(w)).toEqual({
			billsShort: 600_000,
			verdict: { state: "BILLS_SHORT", billsShort: ars(600_000) },
		});
		// Leaving Monthly takes no leftover rule with it: the stored rule stays.
		expect(await envelopeRow(w, "Rent")).toMatchObject({
			kind: "BILL",
			leftoverRule: "SWEEP",
			leftoverSweepToId: w.ids.Dining,
		});

		// 2. A bill that follows a recurring expense.
		const template = await fixtureDb.recurringTemplate.create({
			data: {
				userId: w.userId,
				name: "Rent",
				amount: "3000",
				currency: "ARS",
				frequency: "MONTHLY",
				nextDueDate: new Date("2026-12-20T15:00:00Z"),
				autoPay: false,
			},
		});
		const byTemplate = input(w, "Rent", "BILL", {
			kind: "BILL_TEMPLATE",
			templateId: template.id,
		});
		expect(ok(await wire.setTarget(byTemplate)).result).toEqual({
			changeId: byTemplate.id,
			envelopeId: rent,
			target: snap({
				kind: "BILL",
				targetTemplateId: template.id,
				targetStartMonth: 202611,
			}),
			previous: BILL,
			// A template has no amount of its own to type; the book value is the template's.
			typed: null,
			inBook: ars(300_000),
			incomplete: false,
			version: 3,
		});
		expect(await bills(w)).toMatchObject({ billsShort: 150_000 });

		// 3. A bill that follows a debt's minimum.
		const visa = await fixtureDb.assetAccount.create({
			data: {
				userId: w.userId,
				name: "Visa",
				type: "LIABILITY_CREDIT_CARD",
				currency: "ARS",
				balance: new Prisma.Decimal("20000"),
				minimumPayment: new Prisma.Decimal("5000"),
				dueDate: 20,
			},
		});
		const byDebt = input(w, "Rent", "BILL", {
			kind: "BILL_LIABILITY",
			liabilityId: visa.id,
		});
		expect(ok(await wire.setTarget(byDebt)).result).toEqual({
			changeId: byDebt.id,
			envelopeId: rent,
			target: snap({
				kind: "BILL",
				targetLiabilityId: visa.id,
				targetStartMonth: 202611,
			}),
			previous: snap({
				kind: "BILL",
				targetTemplateId: template.id,
				targetStartMonth: 202611,
			}),
			typed: null,
			inBook: ars(500_000),
			incomplete: false,
			version: 4,
		});
		expect(
			await monthView(w).then((m) => rowOf(m, rent)?.target),
		).toMatchObject({
			kind: "BILL",
			liabilityId: visa.id,
			need: ars(500_000),
			dueDate: "2026-11-20",
			monthsLeft: 1,
		});
		expect(await bills(w)).toMatchObject({ billsShort: 500_000 });

		// 4. A savings goal with an amount and a date.
		const savings = input(w, "Rent", "SAVINGS", {
			kind: "SAVINGS",
			amountMinor: 5_000_000,
			dueDate: "2027-04-20",
		});
		const savedAs = snap({
			kind: "SAVINGS",
			targetAmount: "50000",
			targetDueDate: "2027-04-20",
			targetStartMonth: 202611,
		});
		expect(ok(await wire.setTarget(savings)).result).toEqual({
			changeId: savings.id,
			envelopeId: rent,
			target: savedAs,
			previous: snap({
				kind: "BILL",
				targetLiabilityId: visa.id,
				targetStartMonth: 202611,
			}),
			typed: ars(5_000_000),
			inBook: ars(5_000_000),
			incomplete: false,
			version: 5,
		});
		expect(
			await monthView(w).then((m) => rowOf(m, rent)?.target),
		).toMatchObject({
			kind: "SAVINGS",
			need: ars(833_334),
			monthsLeft: 6,
			perMonth: ars(833_334),
		});
		expect(await bills(w)).toMatchObject({ billsShort: 833_334 });

		// 5. Clear it: no target, every column back to empty, no start month.
		const clear = input(w, "Rent", "NONE", null);
		expect(ok(await wire.setTarget(clear)).result).toEqual({
			changeId: clear.id,
			envelopeId: rent,
			target: snap(),
			previous: savedAs,
			typed: null,
			inBook: null,
			incomplete: false,
			version: 6,
		});
		expect(await monthView(w).then((m) => rowOf(m, rent)?.target)).toBeNull();
		expect(await bills(w)).toEqual({
			billsShort: 0,
			verdict: { state: "USED_UP", billsShort: ars(0) },
		});
		expect(await envelopeRow(w, "Rent")).toMatchObject({
			leftoverRule: "SWEEP",
			leftoverSweepToId: w.ids.Dining,
		});

		// 6. Entering Monthly takes the style's leftover default (Save first: carry) and drops the sweep.
		const monthly = input(w, "Rent", "MONTHLY", {
			kind: "MONTHLY",
			amountMinor: 80_000,
			mode: "REFILL",
			cadence: "MONTH",
		});
		expect(ok(await wire.setTarget(monthly)).result).toEqual({
			changeId: monthly.id,
			envelopeId: rent,
			target: snap({
				kind: "MONTHLY",
				targetAmount: "800",
				targetStartMonth: 202611,
			}),
			previous: snap(),
			typed: ars(80_000),
			inBook: ars(80_000),
			incomplete: false,
			version: 7,
		});
		expect(await envelopeRow(w, "Rent")).toMatchObject({
			kind: "MONTHLY",
			leftoverRule: "CARRY",
			leftoverSweepToId: null,
			limitUndo: null,
		});
		expect(await bills(w)).toMatchObject({ billsShort: 80_000 });

		// The change log: one SET_TARGET row per edit, each holding what it replaced.
		const rows = (await changeRows(w)).filter((r) => r.kind === "SET_TARGET");
		expect(rows.map((r) => r.id).sort()).toEqual(
			[bill, byTemplate, byDebt, savings, clear, monthly]
				.map((i) => i.id)
				.sort(),
		);
		const last = rows.find((r) => r.id === monthly.id);
		expect(last).toMatchObject({
			envelopeId: rent,
			previousName: null,
			undoneAt: null,
			before: {
				target: snap(),
				leftoverRule: "SWEEP",
				leftoverSweepToId: w.ids.Dining,
			},
		});
	});

	it("Monthly to Monthly keeps the stored leftover rule; the answer is the new amount", async () => {
		const { w, wire } = await setup(kind);
		await adminDb.envelope.update({
			where: { id: w.ids.Dining as string },
			data: { leftoverRule: "RETURN" },
		});
		const i = input(w, "Dining", "MONTHLY", {
			kind: "MONTHLY",
			amountMinor: 10_000_000,
			mode: "REFILL",
			cadence: "MONTH",
		});
		expect(ok(await wire.setTarget(i)).result).toEqual({
			changeId: i.id,
			envelopeId: w.ids.Dining,
			target: snap({
				kind: "MONTHLY",
				targetAmount: "100000",
				targetStartMonth: 202611,
			}),
			previous: snap({
				kind: "MONTHLY",
				targetAmount: "200",
				targetStartMonth: 202611,
			}),
			typed: ars(10_000_000),
			inBook: ars(10_000_000),
			incomplete: false,
			// The rule switch above is version 1; the new amount is 2.
			version: 2,
		});
		expect(await envelopeRow(w, "Dining")).toMatchObject({
			leftoverRule: "RETURN",
		});
		// Refill: need = 10_000_000 - (carry 0 + assigned 0).
		expect(
			await monthView(w).then((m) => rowOf(m, w.ids.Dining as string)?.target),
		).toMatchObject({ kind: "MONTHLY", mode: "REFILL", need: ars(10_000_000) });
	});

	it("a target in another currency keeps it; the book value is at blue today, and a missing rate is flagged, never 1", async () => {
		const { w, wire } = await setup(kind);
		// USD 100 at blue 1,545 = 154,500.00 = 15_450_000; the world's blue rate is dated before today.
		const usd = input(w, "Dining", "MONTHLY", {
			kind: "MONTHLY",
			amountMinor: 10_000,
			mode: "REFILL",
			cadence: "MONTH",
			currency: "USD",
		});
		const done = ok(await wire.setTarget(usd)).result;
		expect(done).toMatchObject({
			target: { targetAmount: "100", targetCurrency: "USD" },
			typed: { minor: 10_000, currency: "USD" },
			inBook: ars(15_450_000),
			incomplete: false,
		});
		// EUR has no rate: the need reads 0 and the answer says so.
		const eur = input(w, "Dining", "MONTHLY", {
			kind: "MONTHLY",
			amountMinor: 10_000,
			mode: "REFILL",
			cadence: "MONTH",
			currency: "EUR",
		});
		expect(ok(await wire.setTarget(eur)).result).toMatchObject({
			target: { targetAmount: "100", targetCurrency: "EUR" },
			typed: { minor: 10_000, currency: "EUR" },
			inBook: null,
			incomplete: true,
		});
	});

	it("refusals: a Bills kind on Everything else, a template that is not monthly, quarterly or yearly, a non-debt account", async () => {
		const { w, wire } = await setup(kind);
		const everythingElse = refused(
			await wire.setTarget(
				input(w, "Spending", "BILL", {
					kind: "BILL",
					amountMinor: 100,
					dueDate: "2026-12-20",
					repeat: null,
				}),
			),
		);
		expect(everythingElse.status).toBe(400);
		expect(says(everythingElse)).toBe(
			"Everything else is a Monthly or No target envelope",
		);
		const weekly = await fixtureDb.recurringTemplate.create({
			data: {
				userId: w.userId,
				name: "Gym",
				amount: "10",
				currency: "ARS",
				frequency: "WEEKLY",
				nextDueDate: new Date("2026-12-20T15:00:00Z"),
				autoPay: false,
			},
		});
		const byWeekly = refused(
			await wire.setTarget(
				input(w, "Rent", "BILL", {
					kind: "BILL_TEMPLATE",
					templateId: weekly.id,
				}),
			),
		);
		expect(byWeekly.status).toBe(400);
		expect(says(byWeekly)).toBe(
			"a bill follows a recurring expense that repeats monthly, quarterly or yearly",
		);
		const cash = await fixtureDb.assetAccount.create({
			data: {
				userId: w.userId,
				name: "Wallet",
				type: "CASH",
				currency: "ARS",
				balance: new Prisma.Decimal("10"),
			},
		});
		const byCash = refused(
			await wire.setTarget(
				input(w, "Rent", "BILL", {
					kind: "BILL_LIABILITY",
					liabilityId: cash.id,
				}),
			),
		);
		expect(byCash.status).toBe(400);
		expect(says(byCash)).toBe("a bill follows one of your debts");
		// A kind that does not match its target input.
		const mismatch = refused(
			await wire.setTarget(
				input(w, "Rent", "SAVINGS", {
					kind: "MONTHLY",
					amountMinor: 1,
					mode: "REFILL",
					cadence: "MONTH",
				}),
			),
		);
		expect(mismatch.status).toBe(400);
		expect(says(mismatch)).toBe("a MONTHLY target needs a MONTHLY envelope");
		// Nothing was written by any refusal.
		expect(await changeRows(w)).toHaveLength(0);
		expect(await envelopeRow(w, "Rent")).toMatchObject({
			kind: "MONTHLY",
			targetStartMonth: 202611,
		});
	});
});

describe.each(["v1", "trpc"] as const)(
	"targetStartMonth over %s is the server's current month at send",
	(kind) => {
		const turn = (iso: string) => new Date(iso);
		it("Dec 5 00:30 in Buenos Aires is month 202612; Dec 4 23:30 is still 202611", async () => {
			// 2026-12-05T02:30Z = Dec 4 23:30 local: the month has not turned.
			const before = await setup(kind, {
				clockAfter: turn("2026-12-05T02:30:00Z"),
			});
			const a = input(before.w, "Dining", "MONTHLY", {
				kind: "MONTHLY",
				amountMinor: 50_000,
				mode: "REFILL",
				cadence: "MONTH",
			});
			expect(ok(await before.wire.setTarget(a)).result).toMatchObject({
				target: { targetStartMonth: 202611 },
			});
			// 2026-12-05T03:30Z = Dec 5 00:30 local.
			const after = await setup(kind, {
				clockAfter: turn("2026-12-05T03:30:00Z"),
			});
			const b = input(after.w, "Dining", "MONTHLY", {
				kind: "MONTHLY",
				amountMinor: 50_000,
				mode: "REFILL",
				cadence: "MONTH",
			});
			expect(ok(await after.wire.setTarget(b)).result).toMatchObject({
				target: { targetStartMonth: 202612 },
			});
		});
	},
);
