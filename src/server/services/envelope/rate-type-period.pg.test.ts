/**
 * What a budget book writes and shows today uses the rate type of its current
 * month's period, not of its first one. An ARS book that starts in August on
 * blue (1 USD = 1,545 ARS) and is on MEP (1 USD = 1,450 ARS) from October on.
 * Expected values by hand, in ARS cents:
 *
 *   USD 100 on MEP:  100 x 1,450 = 145,000.00 (14,500,000)
 *   USD 100 on blue: 100 x 1,545 = 154,500.00 (15,450,000)
 *   ARS 145,000.00 on MEP is USD 145,000 / 1,450 = 100.00
 *     (on blue it would be 145,000 / 1,545 = 93.85)
 *   ARS 154,500.00 on blue is USD 154,500 / 1,545 = 100.00
 *
 * The clock runs in 2031, on rates no other file prices anything with. They
 * are deleted at the end: a read of the newest rate must not find them.
 */
import { randomUUID } from "node:crypto";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { forUser } from "~/server/services/preview";
import { adminDb, fixtureDb } from "~/test/pg-harness";
import { arsUser } from "../accounts/test-fixtures";
import { setupInput } from "./__tests__/pg-fixture";
import {
	reconcileMutation,
	setBookPeriodMutation,
	setLimitMutation,
	setStyleMutation,
	welcomeBackMutation,
} from "./book.mutation";
import { getBankCheck } from "./book-read.service";
import { confirmStartingMoneyMutation } from "./crud.mutation";
import { currentRateType } from "./rate-book";
import { getMonth, getMonthSummary } from "./read.service";
import { setupEnvelopeBook } from "./setup.mutation";

const AUGUST = "2031-08-05";
const SEPTEMBER = "2031-09-10";
const OCTOBER = "2031-10-10";
const on = (day: string) => new Date(`${day}T15:00:00Z`);
const ars = (minor: number) => ({ minor, currency: "ARS" });

const rateIds: Record<string, string> = {};
beforeAll(async () => {
	const rows = await adminDb.exchangeRate.createManyAndReturn({
		data: (
			[
				["blue", "1545"],
				["mep", "1450"],
				["official", "1000"],
			] as const
		).map(([type, rate]) => ({
			date: new Date("2031-08-01T00:00:00Z"),
			currency: "ARS",
			type,
			rate,
		})),
		select: { id: true, type: true },
	});
	for (const r of rows) rateIds[r.type] = r.id;
});
afterAll(() =>
	adminDb.exchangeRate.deleteMany({
		where: { id: { in: Object.values(rateIds) } },
	}),
);

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(on(AUGUST));
});
afterEach(() => {
	vi.useRealTimers();
});

/** A book from August on blue; with `mep` it is on MEP from October, asked for in September. */
async function book(o: { style: "LIMITS" | "FLEX"; mep: boolean }) {
	const { user } = await arsUser();
	// Their first favorite ARS rate is blue, so the book starts on it.
	await adminDb.exchangeRateFavorite.create({
		data: { userId: user.id, exchangeRateId: rateIds.blue as string, order: 0 },
	});
	const dining = await fixtureDb.category.create({
		data: { name: "Dining", color: "blue", userId: user.id },
	});
	const { groups, envelopes } = setupInput({ rent: "", dining: dining.id });
	await forUser(user.id).apply(setupEnvelopeBook, {
		style: o.style,
		groups,
		// Nothing is planned, so the budget holds what came in and no more.
		envelopes: envelopes
			.filter((e) => e.key !== "rent")
			.map(({ target: _, ...e }) => e),
		timeZone: "UTC",
	});
	const { id: bookId, envelopes: made } =
		await adminDb.budgetBook.findFirstOrThrow({
			where: { createdById: user.id },
			include: { envelopes: true, periods: true },
		});
	vi.setSystemTime(on(SEPTEMBER));
	if (o.mep) {
		const { value } = await forUser(user.id).apply(setBookPeriodMutation, {
			rateType: "mep",
		});
		expect(value).toMatchObject({
			fromMonth: 203110,
			rateType: "mep",
			previous: { rateType: "blue" },
		});
	}
	return {
		userId: user.id,
		bookId,
		dining: dining.id,
		envelopeId: made.find((e) => e.name === "Dining")?.id as string,
	};
}

const usdAccount = (userId: string) =>
	fixtureDb.assetAccount.create({
		data: {
			userId,
			name: "Dollars",
			type: "CASH",
			currency: "USD",
			balance: "100",
			inBudget: true,
		},
	});

const income = (userId: string, amount: string) =>
	fixtureDb.expense.create({
		data: {
			userId,
			title: "Salary",
			amount,
			currency: "ARS",
			date: on(SEPTEMBER),
			amountInUSD: "0",
			exchangeRate: "1545",
			pricingSource: "MANUAL",
			direction: "IN",
			inType: "INCOME",
		},
	});

/** The one row of `entryKind` the budget wrote. */
async function written(userId: string, entryKind: string) {
	const e = await fixtureDb.expense.findFirstOrThrow({
		where: { userId, entryKind: entryKind as "ADJUSTMENT" },
	});
	return {
		amount: e.amount.toFixed(2),
		direction: e.direction,
		usd: e.amountInUSD.toFixed(2),
		rate: e.exchangeRate.toFixed(),
		type: e.pricingSource,
	};
}

/** Each case on both books: with October on MEP, and with the one period of August. */
const BOOKS = [
	{ name: "a second period on MEP", mep: true, minor: 14_500_000 },
	{ name: "one period on blue", mep: false, minor: 15_450_000 },
] as const;

describe.each(BOOKS)("in October, with $name", ({ mep, minor }) => {
	const text = (minor / 100).toFixed(2);
	const row = (direction: "IN" | "OUT") => ({
		amount: text,
		direction,
		// Worth USD 100 at the type in force, whichever it is.
		usd: "100.00",
		rate: mep ? "1450" : "1545",
		type: mep ? "mep" : "blue",
	});

	it("the bank check values USD 100", async () => {
		const b = await book({ style: "FLEX", mep });
		await usdAccount(b.userId);
		vi.setSystemTime(on(OCTOBER));
		expect(await getBankCheck(b.userId)).toMatchObject({
			accounts: [{ name: "Dollars", value: ars(minor) }],
			bank: ars(minor),
			incomplete: false,
			missingRates: [],
		});
	});

	it("a limit of USD 100 funds the month", async () => {
		const b = await book({ style: "LIMITS", mep });
		vi.setSystemTime(on(OCTOBER));
		const { value } = await forUser(b.userId).apply(setLimitMutation, {
			id: randomUUID(),
			envelopeId: b.envelopeId,
			amountMinor: 10_000,
			currency: "USD",
			scope: "FROM_NOW_ON",
		});
		expect(value.limitInBook).toEqual(ars(minor));
	});

	it("matching the bank stores the row's USD value", async () => {
		const b = await book({ style: "FLEX", mep });
		vi.setSystemTime(on(OCTOBER));
		await forUser(b.userId).apply(reconcileMutation, {
			id: randomUUID(),
			bankMinor: minor,
		});
		expect(await written(b.userId, "ADJUSTMENT")).toEqual(row("IN"));
	});

	it("Set what I have now stores the row's USD value", async () => {
		const b = await book({ style: "FLEX", mep });
		vi.setSystemTime(on(OCTOBER));
		await forUser(b.userId).apply(welcomeBackMutation, {
			choice: "SET_HAVE_NOW",
			id: randomUUID(),
			amountMinor: minor,
		});
		expect(await written(b.userId, "ADJUSTMENT")).toEqual(row("IN"));
	});

	it("leaving Limits stores the row's USD value", async () => {
		const b = await book({ style: "LIMITS", mep });
		vi.setSystemTime(on(OCTOBER));
		await forUser(b.userId).apply(setStyleMutation, {
			id: randomUUID(),
			style: "FLEX",
			haveNowMinor: minor,
			leftovers: "KEEP",
		});
		expect(await written(b.userId, "ADJUSTMENT")).toEqual(row("IN"));
	});

	it("starting money stores the row's USD value", async () => {
		const b = await book({ style: "FLEX", mep });
		vi.setSystemTime(on(OCTOBER));
		await forUser(b.userId).apply(confirmStartingMoneyMutation, {
			id: randomUUID(),
			amountMinor: minor,
		});
		expect(await written(b.userId, "STARTING_BALANCE")).toEqual(row("IN"));
	});

	it("starting money below what the budget holds stores the shortfall's USD value", async () => {
		const b = await book({ style: "FLEX", mep });
		await income(b.userId, text);
		vi.setSystemTime(on(OCTOBER));
		await forUser(b.userId).apply(confirmStartingMoneyMutation, {
			id: randomUUID(),
			amountMinor: 0,
		});
		expect(await written(b.userId, "ADJUSTMENT")).toEqual(row("OUT"));
	});
});

describe("months before the change", () => {
	it("a pending change values nothing yet: September still reads blue", async () => {
		const b = await book({ style: "FLEX", mep: true });
		await usdAccount(b.userId);
		expect((await getBankCheck(b.userId))?.bank).toEqual(ars(15_450_000));
	});

	it("a closed month keeps its figures when October writes at MEP", async () => {
		const b = await book({ style: "FLEX", mep: true });
		await fixtureDb.expense.create({
			data: {
				userId: b.userId,
				title: "Dinner",
				amount: "100",
				currency: "USD",
				date: on(SEPTEMBER),
				categoryId: b.dining,
				amountInUSD: "100",
				exchangeRate: "1",
				pricingSource: "MANUAL",
			},
		});
		const september = async () => {
			const m = await getMonth(b.userId, 203109);
			return m?.groups
				.flatMap((g) => g.envelopes)
				.find((e) => e.id === b.envelopeId)?.activity;
		};
		vi.setSystemTime(on(OCTOBER));
		// Spent in September, so blue: 100 x 1,545.
		expect(await september()).toEqual(ars(-15_450_000));
		const closed = await getMonthSummary(b.userId, 203109);
		await forUser(b.userId).apply(reconcileMutation, {
			id: randomUUID(),
			bankMinor: 14_500_000,
		});
		expect(await september()).toEqual(ars(-15_450_000));
		expect(await getMonthSummary(b.userId, 203109)).toEqual(closed);
	});

	it("a month before the first period has the first period's type", () => {
		const of = (currentMonth: number) =>
			currentRateType({
				input: { currentMonth },
				valuation: {
					defaultRateType: "blue",
					periods: [
						{ fromMonth: 203108, startDay: 1, rateType: "blue" },
						{ fromMonth: 203110, startDay: 1, rateType: "mep" },
					],
				},
			});
		expect([203107, 203108, 203109, 203110, 203201].map(of)).toEqual([
			"blue",
			"blue",
			"blue",
			"mep",
			"mep",
		]);
	});
});
