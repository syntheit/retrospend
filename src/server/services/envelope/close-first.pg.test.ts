/**
 * A rule change closes the finished months first (B7: a closed month keeps
 * the rules it closed under; a change applies from the next close). setTarget
 * and setLimit (kind), setStyle and revertStyle (leftover rules), revertLimit
 * and undoChange (both restore kind and rules) all rewrite what ruleAtClose
 * reads, and the engine closes a month with no MonthClose row by today's
 * rules, so a change made after the month turns and before any budget read
 * used to rewrite how last month closed. Each now closes first, as
 * createEnvelope and updateEnvelope already did. For the Limits writes that
 * also means this month's plan funding runs before their own funding delta
 * (a PLAN_FUND row of the delta's would count as "funded" and skip every
 * other envelope).
 *
 * Setting: an ARS book valued at blue (1,545 per USD, dated 2026-10-01),
 * Buenos Aires (UTC-3), months start on the 1st. Set up on Oct 10 (current
 * month 202610), the clock then turns to Nov 2 (202611): October is the
 * month that has not closed yet. Targets are left off, except where a Limits
 * case names Rent's 5,000.00 (500,000) so there is a plan to fund. Minor
 * units (2 decimals).
 *
 * October: starting money 1,000,000.00 (100,000,000). Dining assigned
 * 300,000.00 (30,000,000), spent ARS 100,000.00 plus USD 10 at blue
 * (10 x 1,545 = 15,450.00): spent 115,450.00 (11,545,000). Dining's Left at
 * October's end = 30,000,000 - 11,545,000 = 18,455,000.
 *
 * Closed by Carry: November's Dining carry is 18,455,000 and To assign stays
 * at 100,000,000 - 30,000,000 = 70,000,000. Closed by Return: the carry is 0
 * and the 18,455,000 goes back, so To assign = 70,000,000 + 18,455,000 =
 * 88,455,000.
 *
 * Limits cases (the book switches to Limits on Oct 11, so plan funding starts
 * with November): Rent's 500,000 is funded when November opens, which moves
 * Rent's Left to 500,000 and To assign down by 500,000. A limit of 10,000.00
 * (1,000,000) on Dining makes what it is assigned 1,000,000: in October that
 * takes 29,000,000 of the 30,000,000 back, so with 11,545,000 spent its Left
 * is 1,000,000 - 11,545,000 = -10,545,000 and To assign 99,000,000. Nothing
 * is left to return, and November's To assign pays the 10,545,000.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { SetupInput } from "~/lib/schemas/envelope";
import { forUser } from "~/server/services/preview";
import { adminDb, fixtureDb } from "~/test/pg-harness";
import { Prisma } from "~prisma";
import { seedUser, setupInput } from "./__tests__/pg-fixture";
import {
	revertLimitMutation,
	revertStyleMutation,
	setLimitMutation,
	setStyleMutation,
} from "./book.mutation";
import { setTargetMutation, undoChangeMutation } from "./crud.mutation";
import { getMonth, getMonthSummary } from "./read.service";
import { setupEnvelopeBook } from "./setup.mutation";

const ZONE = "America/Argentina/Buenos_Aires";
const OCT_10 = new Date("2026-10-10T15:00:00Z");
const OCT_11 = new Date("2026-10-11T15:00:00Z");
const OCT_20 = new Date("2026-10-20T15:00:00Z");
const NOV_2 = new Date("2026-11-02T15:00:00Z");
const OCT = 202610;
const PER_USD = "1545";

const LEFT_OCT = 18_455_000;
const NOT_PLANNED_CARRY = 70_000_000;
const NOT_PLANNED_RETURN = 88_455_000;

/** Rates dated before every row: blue prices the book, official is what the setup reads for its starting balance. */
const RATES = [
	["blue", PER_USD],
	["official", "1000"],
] as const;
const RATE_DAY = new Date("2026-10-01T00:00:00.000Z");

beforeAll(async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(OCT_10);
	for (const [type, rate] of RATES)
		await adminDb.exchangeRate.upsert({
			where: {
				date_currency_type: { date: RATE_DAY, currency: "ARS", type },
			},
			create: { date: RATE_DAY, currency: "ARS", type, rate },
			update: { rate },
		});
});

afterAll(async () => {
	vi.useRealTimers();
	await adminDb.exchangeRate.deleteMany({
		where: {
			date: RATE_DAY,
			currency: "ARS",
			type: { in: RATES.map(([type]) => type) },
		},
	});
});

function setupOf(s: { rent: string; dining: string }): SetupInput {
	const base = setupInput(s);
	return {
		...base,
		currency: "ARS",
		startingMoneyMinor: 100_000_000,
		envelopes: base.envelopes.map(({ target: _t, ...e }) => e),
	};
}

interface World {
	userId: string;
	bookId: string;
	dining: string;
	rent: string;
	/** The id of the edit a case prepared, for the one that undoes it. */
	changeId?: string;
}

async function world(): Promise<World> {
	vi.setSystemTime(OCT_10);
	const s = await seedUser();
	await adminDb.user.update({
		where: { id: s.user.id },
		data: {
			homeCurrency: "ARS",
			fiscalMonthStartDay: 1,
			timeZone: ZONE,
		},
	});
	await forUser(s.user.id).apply(setupEnvelopeBook, {
		...setupOf(s),
		timeZone: ZONE,
	});
	const book = await adminDb.budgetBook.findFirstOrThrow({
		where: { createdById: s.user.id },
		include: { envelopes: true },
	});
	await adminDb.bookPeriod.updateMany({
		where: { bookId: book.id },
		data: { rateType: "blue" },
	});
	const dining = book.envelopes.find((e) => e.name === "Dining")?.id as string;
	await adminDb.budgetMovement.create({
		data: {
			id: randomUUID(),
			bookId: book.id,
			month: OCT,
			toEnvelopeId: dining,
			amount: "300000",
			kind: "ASSIGN",
			actorUserId: s.user.id,
		},
	});
	const row = (amount: string, currency: string, at: string) => {
		const a = new Prisma.Decimal(amount);
		return fixtureDb.expense.create({
			data: {
				userId: s.user.id,
				title: "Row",
				amount: a,
				currency,
				date: new Date(at),
				categoryId: s.dining,
				amountInUSD: currency === "USD" ? a : a.div(PER_USD).toDecimalPlaces(8),
				exchangeRate: currency === "USD" ? 1 : new Prisma.Decimal(PER_USD),
				pricingSource: "MANUAL",
				direction: "OUT",
				entryKind: "STANDARD",
			},
		});
	};
	await row("100000", "ARS", "2026-10-12T15:00:00Z");
	await row("10", "USD", "2026-10-13T15:00:00Z");
	const rent = book.envelopes.find((e) => e.name === "Rent")?.id as string;
	return { userId: s.user.id, bookId: book.id, dining, rent };
}

const noneYet = (w: World) =>
	adminDb.monthClose.count({ where: { bookId: w.bookId } });

/** What the month that closed last and the month after it show for Dining (and Rent's Left in November). */
async function shown(w: World) {
	const nov = await getMonth(w.userId);
	const oct = await getMonthSummary(w.userId, OCT);
	const dining = oct?.summary.envelopes.find((e) => e.id === w.dining);
	const leftOf = (id: string) =>
		nov?.groups.flatMap((g) => g.envelopes).find((e) => e.id === id)?.left
			.minor;
	return {
		rule: dining?.rule,
		left: dining?.left,
		carried: dining?.carried,
		novLeft: leftOf(w.dining),
		novRent: leftOf(w.rent),
		toAssign: nov?.toAssign.amount.minor,
	};
}

const CARRIED = {
	rule: "CARRY",
	left: LEFT_OCT,
	carried: LEFT_OCT,
	novLeft: LEFT_OCT,
	novRent: 0,
	toAssign: NOT_PLANNED_CARRY,
};
const RETURNED = {
	rule: "RETURN",
	left: LEFT_OCT,
	carried: 0,
	novLeft: 0,
	novRent: 0,
	toAssign: NOT_PLANNED_RETURN,
};

const RENT_PLAN = 500_000;
const DINING_LIMIT = 1_000_000;
/** October's Left and To assign once Dining's limit is 1,000,000 with 11,545,000 spent. */
const LIMITED_OCT = -10_545_000;
const NOT_PLANNED_LIMITED = 99_000_000;

/** A Limits book (funding from November) whose Rent has a 5,000.00 target, so November has a plan to fund. */
async function limitsBook(w: World) {
	await adminDb.envelope.update({
		where: { id: w.rent },
		data: {
			kind: "MONTHLY",
			targetAmount: "5000",
			targetMode: "SET_ASIDE",
			targetCadence: "MONTH",
			targetStartMonth: OCT,
		},
	});
	vi.setSystemTime(OCT_11);
	await forUser(w.userId).apply(setStyleMutation, {
		id: randomUUID(),
		style: "LIMITS",
		leftovers: "STYLE_DEFAULT",
	});
}

/** Dining is a No target envelope that still stores Return: it closes by Carry until a limit makes it Monthly. */
const diningNoTarget = (w: World) =>
	adminDb.envelope.update({
		where: { id: w.dining },
		data: { kind: "NONE", leftoverRule: "RETURN" },
	});

const monthly = {
	kind: "MONTHLY" as const,
	target: {
		kind: "MONTHLY" as const,
		amountMinor: 1_000_000,
		mode: "SET_ASIDE" as const,
		cadence: "MONTH" as const,
	},
};

const setTargetInput = (
	w: World,
	input: typeof monthly | { kind: "NONE"; target: null },
) => ({ id: randomUUID(), envelopeId: w.dining, ...input });

/** What a write returns: the figures it moves and the ones it checked and leaves. */
interface Answer {
	value: unknown;
	changes: ReadonlyArray<{ id: string }>;
	unchanged: ReadonlyArray<{ id: string }>;
}

/** The write under test with its input fixed, so a preview and an apply run the same call. */
interface Call {
	preview: () => Promise<Answer>;
	apply: () => Promise<Answer>;
}

const setStyleCall = (w: World): Call => {
	const input = {
		id: randomUUID(),
		style: "LIMITS" as const,
		leftovers: "STYLE_DEFAULT" as const,
	};
	const db = forUser(w.userId);
	return {
		preview: () => db.preview(setStyleMutation, input),
		apply: () => db.apply(setStyleMutation, input),
	};
};

const CASES: Array<{
	name: string;
	/** Before the turn: puts Dining on the rule it closes under until the change. */
	prepare: (w: World) => Promise<void>;
	call: (w: World) => Call;
	closedBefore: typeof CARRIED;
	closedAfter: typeof CARRIED;
	/** Figures the change must not move: last month's close is not its to rewrite. */
	stable: readonly string[];
}> = [
	{
		name: "setTarget leaving Monthly (Return to No target)",
		prepare: async (w) => {
			await adminDb.envelope.update({
				where: { id: w.dining },
				data: { leftoverRule: "RETURN" },
			});
		},
		call: (w) => {
			const input = setTargetInput(w, { kind: "NONE", target: null });
			const db = forUser(w.userId);
			return {
				preview: () => db.preview(setTargetMutation, input),
				apply: () => db.apply(setTargetMutation, input),
			};
		},
		closedBefore: RETURNED,
		closedAfter: CARRIED,
		stable: ["budget.notPlannedYet", "envelope.left"],
	},
	{
		// Pinned: a target set in a Limits book is funded from the next month (a change applies from the next close); November's plan was funded when it opened.
		name: "setTarget entering Monthly in a Limits book (Rent has a target)",
		prepare: async (w) => {
			await adminDb.envelope.update({
				where: { id: w.dining },
				data: { kind: "NONE" },
			});
			await limitsBook(w);
		},
		call: (w) => {
			const input = setTargetInput(w, monthly);
			const db = forUser(w.userId);
			return {
				preview: () => db.preview(setTargetMutation, input),
				apply: () => db.apply(setTargetMutation, input),
			};
		},
		closedBefore: {
			...CARRIED,
			novRent: RENT_PLAN,
			toAssign: NOT_PLANNED_CARRY - RENT_PLAN,
		},
		// Set before the turn, Dining's 10,000.00 plan is funded with Rent's when November opens.
		closedAfter: {
			...RETURNED,
			novLeft: DINING_LIMIT,
			novRent: RENT_PLAN,
			toAssign: NOT_PLANNED_RETURN - RENT_PLAN - DINING_LIMIT,
		},
		// Not To assign: the figures are read before the lazy close, so November's plan funding of Rent (500,000) shows in the preview as To assign moving, as it does for createEnvelope. Dining's Left must not move.
		stable: ["envelope.left"],
	},
	{
		name: "setStyle to Limits (leftovers follow the style, Carry to Return)",
		prepare: async () => {},
		call: setStyleCall,
		closedBefore: CARRIED,
		closedAfter: RETURNED,
		stable: [],
	},
	{
		name: "revertStyle (undo of a switch to Limits, Return back to Carry)",
		prepare: async (w) => {
			vi.setSystemTime(OCT_11);
			await forUser(w.userId).apply(setStyleMutation, {
				id: randomUUID(),
				style: "LIMITS",
				leftovers: "STYLE_DEFAULT",
			});
		},
		call: (w) => {
			const db = forUser(w.userId);
			return {
				preview: () => db.preview(revertStyleMutation, {}),
				apply: () => db.apply(revertStyleMutation, {}),
			};
		},
		closedBefore: RETURNED,
		closedAfter: CARRIED,
		stable: [],
	},
	{
		name: "setLimit from now on (No target storing Return becomes Monthly)",
		prepare: async (w) => {
			await limitsBook(w);
			await diningNoTarget(w);
		},
		call: (w) => {
			const input = {
				id: randomUUID(),
				envelopeId: w.dining,
				amountMinor: DINING_LIMIT,
				scope: "FROM_NOW_ON" as const,
			};
			const db = forUser(w.userId);
			return {
				preview: () => db.preview(setLimitMutation, input),
				apply: () => db.apply(setLimitMutation, input),
			};
		},
		// Closed by Carry; November's plan funds Rent, then the limit funds Dining.
		closedBefore: {
			...CARRIED,
			novLeft: LEFT_OCT + DINING_LIMIT,
			novRent: RENT_PLAN,
			toAssign: NOT_PLANNED_CARRY - RENT_PLAN - DINING_LIMIT,
		},
		// Set on Oct 20: October's 30,000,000 becomes 1,000,000; November pays the overspend and funds both plans.
		closedAfter: {
			rule: "RETURN",
			left: LIMITED_OCT,
			carried: 0,
			novLeft: DINING_LIMIT,
			novRent: RENT_PLAN,
			toAssign: NOT_PLANNED_LIMITED + LIMITED_OCT - RENT_PLAN - DINING_LIMIT,
		},
		stable: [],
	},
	{
		name: "revertLimit (undo of a from-now-on limit, Monthly Return back to No target)",
		prepare: async (w) => {
			await limitsBook(w);
			await diningNoTarget(w);
			vi.setSystemTime(OCT_11);
			await forUser(w.userId).apply(setLimitMutation, {
				id: randomUUID(),
				envelopeId: w.dining,
				amountMinor: DINING_LIMIT,
				scope: "FROM_NOW_ON",
			});
		},
		call: (w) => {
			const input = { id: randomUUID(), envelopeId: w.dining };
			const db = forUser(w.userId);
			return {
				preview: () => db.preview(revertLimitMutation, input),
				apply: () => db.apply(revertLimitMutation, input),
			};
		},
		// Closed by Monthly Return with October's limit gone over (-10,545,000). November funds Rent and, while the limit stands, Dining; the undo then takes Dining's back to the 0 it had funded before.
		closedBefore: {
			rule: "RETURN",
			left: LIMITED_OCT,
			carried: 0,
			novLeft: 0,
			novRent: RENT_PLAN,
			toAssign: NOT_PLANNED_LIMITED + LIMITED_OCT - RENT_PLAN,
		},
		// Undone on Oct 20: October's funding goes back, No target closes by Carry.
		closedAfter: {
			...CARRIED,
			novRent: RENT_PLAN,
			toAssign: NOT_PLANNED_CARRY - RENT_PLAN,
		},
		stable: [],
	},
	{
		name: "undoChange of a target change (No target back to Monthly Return)",
		prepare: async (w) => {
			await adminDb.envelope.update({
				where: { id: w.dining },
				data: { leftoverRule: "RETURN" },
			});
			vi.setSystemTime(OCT_11);
			const set = await forUser(w.userId).apply(
				setTargetMutation,
				setTargetInput(w, { kind: "NONE", target: null }),
			);
			w.changeId = set.value.changeId;
		},
		call: (w) => {
			const input = { id: w.changeId as string };
			const db = forUser(w.userId);
			return {
				preview: () => db.preview(undoChangeMutation, input),
				apply: () => db.apply(undoChangeMutation, input),
			};
		},
		closedBefore: CARRIED,
		closedAfter: RETURNED,
		stable: ["budget.notPlannedYet", "envelope.left"],
	},
];

describe.each(CASES)("$name", (c) => {
	it("after the turn and before any read, last month closes under the old rule", async () => {
		const w = await world();
		await c.prepare(w);
		vi.setSystemTime(NOV_2);
		expect(await noneYet(w)).toBe(0);
		const call = c.call(w);

		const preview = await call.preview();
		// A preview writes nothing, closes included, and moves no figure of the close.
		expect(await noneYet(w)).toBe(0);
		for (const id of c.stable)
			expect(preview.changes.map((x) => x.id)).not.toContain(id);

		await call.apply();
		expect(await shown(w)).toEqual(c.closedBefore);
		const closes = await adminDb.monthClose.findMany({
			where: { bookId: w.bookId },
		});
		expect(closes.map((x) => x.month)).toEqual([OCT]);
	});

	it("a change made before the turn applies to the close as usual", async () => {
		const w = await world();
		await c.prepare(w);
		vi.setSystemTime(OCT_20);
		await c.call(w).apply();
		vi.setSystemTime(NOV_2);
		expect(await shown(w)).toEqual(c.closedAfter);
	});

	it("the preview equals the result", async () => {
		const w = await world();
		await c.prepare(w);
		vi.setSystemTime(NOV_2);
		const call = c.call(w);
		const preview = await call.preview();
		const applied = await call.apply();
		expect(applied.value).toEqual(preview.value);
		expect(applied.changes).toEqual(preview.changes);
		expect(applied.unchanged).toEqual(preview.unchanged);
	});
});
