/**
 * How the server closes budget months today, pinned before the close math
 * moves into the domain (PR0 of docs/roadmap/slice-device-month-close.md).
 * No behavior is decided here: each expected value is what the code does
 * now, derived by hand. Real Postgres, through RLS, frozen clock.
 *
 * ARS book (blue 1,545 per USD, dated Sep 1), Buenos Aires (UTC-3), start
 * day 1, set up Oct 1. Minor units (centavos) in comments. Starting money
 * 1,000,000.00 = 100,000,000.
 *
 * October (202610), Assigned from To assign: Dining 300,000.00, Rent
 * 400,000.00, Groceries 200,000.00 (90,000,000 in all). Rules: Dining Carry,
 * Rent Return, Groceries Sweep into Everything else.
 *   Dining spends ARS 100,000.00 and USD 10 at blue (10 x 1,545 = 15,450.00):
 *     11,545,000. Left 30,000,000 - 11,545,000 = 18,455,000, all carried.
 *   Rent spends 250,000.00 (25,000,000). Left 15,000,000, all returned.
 *   Groceries spends 50,000.00 (5,000,000). Left 15,000,000, all swept.
 *   Everything else spends 20,000.00 (2,000,000) with nothing assigned:
 *     Left -2,000,000, overspent 2,000,000, nothing carried.
 *   Totals: money in 100,000,000, assigned 90,000,000, overspent 2,000,000,
 *   returned 15,000,000.
 * November (202611): Dining spends 10,000.00 (1,000,000): Left 17,455,000.
 *   Everything else opens with the 15,000,000 swept in (carry-in), Rent and
 *   Groceries with 0. On Nov 10 the person paid a USD 20 cost for Paz alone
 *   (Paz owes USD 20.00 = 2,000 minor, held at blue 20 x 1,545 = 30,900.00 =
 *   3,090,000): held for others from November's summary on, not October's.
 * December 2 (the first read): To assign = 100,000,000 - 90,000,000 -
 *   2,000,000 + 15,000,000 - 3,090,000 = 19,910,000; Left 17,455,000 +
 *   15,000,000 = 32,455,000; together 52,365,000 = 100,000,000 - spent
 *   44,545,000 (11,545,000 + 25,000,000 + 5,000,000 + 2,000,000 +
 *   1,000,000) - fronted 3,090,000.
 */

import { randomUUID } from "node:crypto";
import { storedCheckpointSchema } from "@retrospend/api-contract/budget";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { forUser } from "~/server/services/preview";
import { adminDb } from "~/test/pg-harness";
import { Prisma } from "~prisma";
import {
	ARS_RATES,
	arsWorld,
	assign,
	closeAt,
	closesOf,
	installRates,
	JPY_RATES,
	OCT_1,
	removeRates,
	spend,
	stampMarks,
	type World,
	world,
	ZONE_BA,
} from "./__tests__/close-world";
import { invariantAt } from "./__tests__/pg-fixture";
import { setStyleMutation } from "./book.mutation";
import { updateEnvelopeMutation } from "./crud.mutation";
import { getMonth, getMonthSummary } from "./read.service";

const NOV_2 = new Date("2026-11-02T15:00:00Z");
const DEC_2 = new Date("2026-12-02T15:00:00Z");

beforeAll(async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(OCT_1);
	await installRates(ARS_RATES);
	await installRates(JPY_RATES);
});

afterAll(async () => {
	vi.useRealTimers();
	await removeRates(ARS_RATES);
	await removeRates(JPY_RATES);
});

/** The October and November rows of the header, with the rules Carry, Return and Sweep. */
async function rolloverBook() {
	const w = await arsWorld();
	await adminDb.envelope.update({
		where: { id: w.env.Rent },
		data: { leftoverRule: "RETURN" },
	});
	await adminDb.envelope.update({
		where: { id: w.env.Groceries },
		data: {
			leftoverRule: "SWEEP",
			leftoverSweepToId: w.env["Everything else"],
		},
	});
	await assign(w, 202610, "Dining", "300000");
	await assign(w, 202610, "Rent", "400000");
	await assign(w, 202610, "Groceries", "200000");
	const row = (
		amount: string,
		currency: string,
		date: string,
		categoryName?: string,
	) => spend(w, { amount, currency, date, categoryName });
	await row("100000", "ARS", "2026-10-12T15:00:00Z", "Dining");
	await row("10", "USD", "2026-10-13T15:00:00Z", "Dining");
	await row("250000", "ARS", "2026-10-05T15:00:00Z", "Rent");
	await row("50000", "ARS", "2026-10-20T15:00:00Z", "Groceries");
	await row("20000", "ARS", "2026-10-25T15:00:00Z");
	await row("10000", "ARS", "2026-11-05T15:00:00Z", "Dining");
	const paz = await adminDb.shadowProfile.create({
		data: { createdById: w.userId, name: "Paz" },
	});
	await adminDb.sharedTransaction.create({
		data: {
			description: "Dinner for Paz",
			amount: new Prisma.Decimal(20),
			currency: "USD",
			date: new Date("2026-11-10T15:00:00Z"),
			paidByType: "user",
			paidById: w.userId,
			createdByType: "user",
			createdById: w.userId,
			splitParticipants: {
				create: [
					{
						participantType: "shadow",
						participantId: paz.id,
						shareAmount: new Prisma.Decimal(20),
						verificationStatus: "ACCEPTED",
					},
				],
			},
		},
	});
	return { w, paz: paz.id };
}

const envelopeOf = (
	s: NonNullable<Awaited<ReturnType<typeof getMonthSummary>>>,
	id: string,
) => s.summary.envelopes.find((e) => e.id === id);

// The tests in this block are chained on purpose: one book is built once, the
// first test closes October and November, the later ones read those closes,
// and the last changes rules. Run them together, in order.
describe("Carry, Return and Sweep across a close", () => {
	let w: World;
	let paz: string;

	beforeAll(async () => {
		({ w, paz } = await rolloverBook());
	});

	it("the first read on Dec 2 closes October and November, oldest first, as AUTO closes with no late entries, revision, ack or change", async () => {
		const run = await closeAt(w, DEC_2);
		expect(run).toEqual({
			closed: [202610, 202611],
			late: [],
			revised: [],
			funded: 0,
		});
		const rows = await closesOf(w);
		expect(rows.map((r) => r.month)).toEqual([202610, 202611]);
		for (const r of rows)
			expect(r).toMatchObject({
				mode: "AUTO",
				revision: 1,
				lateEntries: 0,
				acknowledgedAt: null,
				ackRevision: null,
				recalc: null,
			});
		// A second read finds nothing to do.
		expect(await closeAt(w, DEC_2)).toEqual({
			closed: [],
			late: [],
			revised: [],
			funded: 0,
		});
	});

	it("October's summary: Carry keeps 18,455,000, Return gives back 15,000,000, Sweep moves 15,000,000, an overspend carries nothing", async () => {
		const oct = await getMonthSummary(w.userId, 202610, DEC_2);
		expect(oct?.summary).toMatchObject({
			month: 202610,
			currency: "ARS",
			moneyIn: 100_000_000,
			assigned: 90_000_000,
			overspent: 2_000_000,
			returned: 15_000_000,
			held: [],
		});
		const s = oct as NonNullable<typeof oct>;
		expect(envelopeOf(s, w.env.Dining as string)).toEqual({
			id: w.env.Dining,
			carryIn: 0,
			assigned: 30_000_000,
			activity: -11_545_000,
			left: 18_455_000,
			rule: "CARRY",
			sweepToId: null,
			carried: 18_455_000,
			returned: 0,
			swept: 0,
			overspent: 0,
		});
		expect(envelopeOf(s, w.env.Rent as string)).toEqual({
			id: w.env.Rent,
			carryIn: 0,
			assigned: 40_000_000,
			activity: -25_000_000,
			left: 15_000_000,
			rule: "RETURN",
			sweepToId: null,
			carried: 0,
			returned: 15_000_000,
			swept: 0,
			overspent: 0,
		});
		expect(envelopeOf(s, w.env.Groceries as string)).toEqual({
			id: w.env.Groceries,
			carryIn: 0,
			assigned: 20_000_000,
			activity: -5_000_000,
			left: 15_000_000,
			rule: "SWEEP",
			sweepToId: w.env["Everything else"],
			carried: 0,
			returned: 0,
			swept: 15_000_000,
			overspent: 0,
		});
		expect(envelopeOf(s, w.env["Everything else"] as string)).toEqual({
			id: w.env["Everything else"],
			carryIn: 0,
			assigned: 0,
			activity: -2_000_000,
			left: -2_000_000,
			rule: "CARRY",
			sweepToId: null,
			carried: 0,
			returned: 0,
			swept: 0,
			overspent: 2_000_000,
		});
		// The routing it closed with: each category to its envelope.
		expect(s.summary.links).toEqual({
			[w.cat.Dining as string]: w.env.Dining,
			[w.cat.Rent as string]: w.env.Rent,
			[w.cat.Groceries as string]: w.env.Groceries,
		});
	});

	it("November's carry-in is what October's rules sent: Dining 18,455,000, Everything else 15,000,000 swept in, Rent and Groceries 0", async () => {
		const nov = await getMonthSummary(w.userId, 202611, DEC_2);
		const s = nov as NonNullable<typeof nov>;
		expect(envelopeOf(s, w.env.Dining as string)).toMatchObject({
			carryIn: 18_455_000,
			activity: -1_000_000,
			left: 17_455_000,
			carried: 17_455_000,
		});
		expect(envelopeOf(s, w.env["Everything else"] as string)).toMatchObject({
			carryIn: 15_000_000,
			left: 15_000_000,
			carried: 15_000_000,
		});
		for (const name of ["Rent", "Groceries"])
			expect(envelopeOf(s, w.env[name] as string)).toMatchObject({
				carryIn: 0,
				left: 0,
				returned: 0,
				swept: 0,
			});
		expect(s.summary).toMatchObject({
			moneyIn: 0,
			assigned: 0,
			overspent: 0,
			returned: 0,
		});
	});

	it("held for others is what is owed by the month's end: nothing in October, Paz's USD 20.00 at blue in November", async () => {
		const oct = await getMonthSummary(w.userId, 202610, DEC_2);
		expect(oct?.summary.held).toEqual([]);
		const nov = await getMonthSummary(w.userId, 202611, DEC_2);
		expect(nov?.summary.held).toEqual([
			{
				counterparty: `shadow:${paz}`,
				currency: "USD",
				native: 2_000,
				held: 3_090_000,
			},
		]);
	});

	it("each close writes its checkpoint: next month's carry-in, the running totals, no missing or approximate rate, and a print", async () => {
		const rows = await closesOf(w);
		const [oct, nov] = rows.map((r) =>
			storedCheckpointSchema.parse(r.checkpoint),
		);
		expect(oct).toMatchObject({
			v: 1,
			month: 202610,
			carry: {
				[w.env.Dining as string]: 18_455_000,
				[w.env["Everything else"] as string]: 15_000_000,
			},
			totals: {
				moneyIn: 100_000_000,
				assigned: 90_000_000,
				overspent: 2_000_000,
				returned: 15_000_000,
				fronted: 0,
				returnedByPeople: 0,
				forgiven: 0,
				oldDebtsPaid: 0,
			},
			missingRates: [],
			approximate: [],
		});
		expect(nov).toMatchObject({
			v: 1,
			month: 202611,
			carry: {
				[w.env.Dining as string]: 17_455_000,
				[w.env["Everything else"] as string]: 15_000_000,
			},
			totals: {
				moneyIn: 100_000_000,
				assigned: 90_000_000,
				overspent: 2_000_000,
				returned: 15_000_000,
				fronted: 3_090_000,
			},
		});
		expect(oct?.print).toBeTruthy();
		// November's rows (and Paz's cost) are in its print and not in October's.
		expect(nov?.print).not.toBe(oct?.print);
	});

	it("December opens from the closes: To assign 19,910,000, Dining 17,455,000, Everything else 15,000,000; the invariant holds", async () => {
		const dec = await getMonth(w.userId, undefined, DEC_2);
		expect(dec?.toAssign.amount.minor).toBe(19_910_000);
		const left = (id: string) =>
			dec?.groups.flatMap((g) => g.envelopes).find((e) => e.id === id)?.left
				.minor;
		expect(left(w.env.Dining as string)).toBe(17_455_000);
		expect(left(w.env["Everything else"] as string)).toBe(15_000_000);
		await expect(invariantAt(w.userId, DEC_2)).resolves.toEqual({
			budget: 52_365_000,
			ledger: 52_365_000,
		});
	});

	it("a rule changed after the close moves no stored summary and no number (B7)", async () => {
		await adminDb.envelope.update({
			where: { id: w.env.Rent },
			data: { leftoverRule: "CARRY" },
		});
		await adminDb.envelope.update({
			where: { id: w.env.Groceries },
			data: { leftoverRule: "RETURN", leftoverSweepToId: null },
		});
		const dec = await getMonth(w.userId, undefined, DEC_2);
		expect(dec?.toAssign.amount.minor).toBe(19_910_000);
		const oct = await getMonthSummary(w.userId, 202610, DEC_2);
		const s = oct as NonNullable<typeof oct>;
		expect(envelopeOf(s, w.env.Rent as string)?.rule).toBe("RETURN");
		expect(envelopeOf(s, w.env.Groceries as string)?.rule).toBe("SWEEP");
		expect((await closesOf(w)).map((r) => r.revision)).toEqual([1, 1]);
	});
});

describe("a write that moves links or rules closes the finished months first", () => {
	/** Setup Oct 1; October has Dining 100,000.00 assigned and 40,000.00 spent (Left 6,000,000). The clock turns to Nov 2 with no read in between. */
	async function afterTheTurn() {
		const w = await arsWorld();
		await assign(w, 202610, "Dining", "100000");
		await spend(w, {
			amount: "40000",
			currency: "ARS",
			date: "2026-10-12T15:00:00Z",
			categoryName: "Dining",
		});
		vi.setSystemTime(NOV_2);
		expect(await closesOf(w)).toEqual([]);
		return w;
	}

	it("moving the Dining category to Groceries before any read: October still closes with the old link and Dining's 6,000,000", async () => {
		const w = await afterTheTurn();
		await forUser(w.userId).apply(updateEnvelopeMutation, {
			id: randomUUID(),
			envelopeId: w.env.Groceries as string,
			categoryIds: [w.cat.Groceries as string, w.cat.Dining as string],
		});
		const rows = await closesOf(w);
		expect(rows.map((r) => r.month)).toEqual([202610]);
		const oct = await getMonthSummary(w.userId, 202610, NOV_2);
		const s = oct as NonNullable<typeof oct>;
		expect(s.summary.links?.[w.cat.Dining as string]).toBe(w.env.Dining);
		expect(envelopeOf(s, w.env.Dining as string)).toMatchObject({
			activity: -4_000_000,
			left: 6_000_000,
			carried: 6_000_000,
		});
		expect(envelopeOf(s, w.env.Groceries as string)?.activity).toBe(0);
		// November opens with the 6,000,000 carried in Dining; a new Dining expense lands in Groceries.
		await spend(w, {
			amount: "1000",
			currency: "ARS",
			date: "2026-11-03T15:00:00Z",
			categoryName: "Dining",
		});
		const nov = await getMonth(w.userId, undefined, NOV_2);
		const left = (id: string) =>
			nov?.groups.flatMap((g) => g.envelopes).find((e) => e.id === id)?.left
				.minor;
		expect(left(w.env.Dining as string)).toBe(6_000_000);
		expect(left(w.env.Groceries as string)).toBe(-100_000);
	});

	it("a style switch before any read: October closes under the old style's rules (Carry), the switch applies from the next close", async () => {
		const w = await afterTheTurn();
		await forUser(w.userId).apply(setStyleMutation, {
			id: randomUUID(),
			style: "LIMITS",
			leftovers: "STYLE_DEFAULT",
		});
		// The switch moved every Monthly envelope from Carry to Return.
		expect(
			(await adminDb.envelope.findMany({ where: { bookId: w.bookId } })).every(
				(e) => e.leftoverRule === "RETURN",
			),
		).toBe(true);
		const rows = await closesOf(w);
		expect(rows.map((r) => r.month)).toEqual([202610]);
		const oct = await getMonthSummary(w.userId, 202610, NOV_2);
		const s = oct as NonNullable<typeof oct>;
		expect(envelopeOf(s, w.env.Dining as string)).toMatchObject({
			rule: "CARRY",
			left: 6_000_000,
			carried: 6_000_000,
			returned: 0,
		});
		expect(s.summary.returned).toBe(0);
		const book = await adminDb.budgetBook.findUniqueOrThrow({
			where: { id: w.bookId },
		});
		expect(book).toMatchObject({
			style: "LIMITS",
			fundingSource: "TARGETS",
			// Switched in November (202611): funded from the next month (SPEC §4.4).
			planFundFrom: 202612,
		});
	});
});

describe("the turn in a zone east of UTC", () => {
	// A JPY book (150 per USD, no minor units), Tokyo (UTC+9), set up Oct 1.
	// Dining is assigned 100,000 and spends 30,000: Left 70,000 in October.
	async function tokyoBook() {
		const w = await world({
			currency: "JPY",
			perUsd: "150",
			rateType: "official",
			zone: "Asia/Tokyo",
			startDay: 1,
			setupAt: OCT_1,
			startingMinor: 1_000_000,
		});
		await assign(w, 202610, "Dining", "100000");
		await spend(w, {
			amount: "30000",
			currency: "JPY",
			date: "2026-10-12T03:00:00Z",
			categoryName: "Dining",
		});
		return w;
	}

	it("Oct 31 15:30 UTC is already Nov 1 in Tokyo: October closes; one minute earlier it does not", async () => {
		const w = await tokyoBook();
		const before = await closeAt(w, new Date("2026-10-31T14:59:00Z"));
		expect(before.closed).toEqual([]);
		expect(await closesOf(w)).toEqual([]);
		const turned = await closeAt(w, new Date("2026-10-31T15:00:00Z"));
		expect(turned.closed).toEqual([202610]);
		const oct = await getMonthSummary(
			w.userId,
			202610,
			new Date("2026-10-31T15:30:00Z"),
		);
		const s = oct as NonNullable<typeof oct>;
		// 0 minor digits: 100,000 - 30,000 is 70,000 minor, carried whole.
		expect(s.summary.currency).toBe("JPY");
		expect(envelopeOf(s, w.env.Dining as string)).toMatchObject({
			assigned: 100_000,
			activity: -30_000,
			left: 70_000,
			carried: 70_000,
		});
		expect(s.summary.moneyIn).toBe(1_000_000);
	});

	/** October closes at the first read of Nov 1 (Tokyo); a Dining 5,000 row dated Oct 20 is then made at `madeAt`; the next read is Nov 8 09:00 Tokyo. */
	async function lateRow(madeAt: Date) {
		const w = await tokyoBook();
		await closeAt(w, new Date("2026-10-31T16:00:00Z"));
		vi.setSystemTime(madeAt);
		await spend(w, {
			amount: "5000",
			currency: "JPY",
			date: "2026-10-20T03:00:00Z",
			categoryName: "Dining",
		});
		await stampMarks(w, madeAt);
		const read = new Date("2026-11-08T00:00:00Z");
		return { w, run: await closeAt(w, read), read };
	}

	it("a change made at Nov 7 16:00 UTC (Nov 8 in Tokyo) is after October's window (ends Nov 7); in UTC it would still be inside", async () => {
		const { w, run, read } = await lateRow(new Date("2026-11-07T16:00:00Z"));
		expect(run).toMatchObject({ late: [], revised: [202610] });
		const oct = await getMonthSummary(w.userId, 202610, read);
		expect(oct).toMatchObject({ revision: 2, lateEntries: null });
		expect(envelopeOf(oct as never, w.env.Dining as string)?.left).toBe(65_000);
	});

	it("the same change made at Nov 7 14:00 UTC (Nov 7 23:00 in Tokyo) is inside the window: October updates in place", async () => {
		const { w, run, read } = await lateRow(new Date("2026-11-07T14:00:00Z"));
		expect(run).toMatchObject({ late: [202610], revised: [] });
		const oct = await getMonthSummary(w.userId, 202610, read);
		expect(oct).toMatchObject({ revision: 1, lateEntries: 1 });
		expect(envelopeOf(oct as never, w.env.Dining as string)?.left).toBe(65_000);
	});
});

describe("a start day of 15", () => {
	// ARS book, Buenos Aires, months run the 15th to the 14th. Set up Oct 20:
	// month 202610 is Oct 15 to Nov 14, its late window ends Nov 21.
	// Dining is assigned 50,000.00 and spends 12,000.00 on Oct 20: Left 3,800,000.
	async function day15Book() {
		const w = await world({
			currency: "ARS",
			perUsd: "1545",
			rateType: "blue",
			zone: ZONE_BA,
			startDay: 15,
			setupAt: new Date("2026-10-20T15:00:00Z"),
			startingMinor: 100_000_000,
		});
		await assign(w, 202610, "Dining", "50000");
		await spend(w, {
			amount: "12000",
			currency: "ARS",
			date: "2026-10-20T15:00:00Z",
			categoryName: "Dining",
		});
		return w;
	}

	it("the month starts on the 15th: it does not close on Nov 1, closes at Nov 15 00:00 local (03:00 UTC)", async () => {
		const w = await day15Book();
		const book = await adminDb.budgetBook.findUniqueOrThrow({
			where: { id: w.bookId },
		});
		expect(book.startMonth).toBe(202610);
		expect((await closeAt(w, new Date("2026-11-01T15:00:00Z"))).closed).toEqual(
			[],
		);
		// Nov 14 23:59 in Buenos Aires is still October.
		expect((await closeAt(w, new Date("2026-11-15T02:59:00Z"))).closed).toEqual(
			[],
		);
		expect((await closeAt(w, new Date("2026-11-15T03:00:00Z"))).closed).toEqual(
			[202610],
		);
		const oct = await getMonthSummary(
			w.userId,
			202610,
			new Date("2026-11-15T03:00:00Z"),
		);
		expect(envelopeOf(oct as never, w.env.Dining as string)).toMatchObject({
			assigned: 5_000_000,
			activity: -1_200_000,
			left: 3_800_000,
			carried: 3_800_000,
		});
	});

	/** October (Oct 15 to Nov 14) closes at Nov 15 03:00 UTC; a Dining 1,000.00 row dated Oct 25 is made at `madeAt`; read on Nov 23. */
	async function lateOn(madeAt: Date) {
		const w = await day15Book();
		await closeAt(w, new Date("2026-11-15T03:00:00Z"));
		vi.setSystemTime(madeAt);
		await spend(w, {
			amount: "1000",
			currency: "ARS",
			date: "2026-10-25T15:00:00Z",
			categoryName: "Dining",
		});
		await stampMarks(w, madeAt);
		return closeAt(w, new Date("2026-11-23T15:00:00Z"));
	}

	it("the late window ends 7 days after Nov 14: a change made Nov 21 is inside, Nov 22 is outside", async () => {
		expect(await lateOn(new Date("2026-11-21T15:00:00Z"))).toMatchObject({
			late: [202610],
			revised: [],
		});
		expect(await lateOn(new Date("2026-11-22T15:00:00Z"))).toMatchObject({
			late: [],
			revised: [202610],
		});
	});
});
