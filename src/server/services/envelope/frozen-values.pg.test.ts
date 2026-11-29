/**
 * Frozen values on Postgres, characterized before they move off the server
 * (slice-sealed-frozen-values.md, PR0). A foreign row is valued at its first
 * budget read and kept in budget_row_value, first insert wins; these tests
 * pin what that means across the things that move under a row: the daily
 * rates rewrite, an edit, a rate type change, a missing or stalled rate, the
 * book zone and a book taken back. Nothing here changes behavior.
 *
 * Setting: ARS home at the blue rate (the stress case), Buenos Aires, one rate
 * row per pair as the sidecar keeps it (exchange_rate is rewritten in place,
 * same date or moved forward), the clock frozen at 2026-11-14T15:00Z unless a
 * test says otherwise. A USD row has no booked home value, so it is valued at
 * the rate: USD 10 at blue 1,400 is ARS 14,000.00 = 1,400,000 minor. The
 * month starts on the 5th, so Nov 6 to Nov 12 are all budget month 202611.
 * Every expected number is derived in the comment of its test.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { userTransaction } from "~/server/db-tx";
import { readFigures } from "~/server/figures/read";
import { forUser } from "~/server/services/preview";
import { adminDb, fixtureDb } from "~/test/pg-harness";
import { Prisma } from "~prisma";
import { seedUser, setupInput } from "./__tests__/pg-fixture";
import { undoWith } from "./__tests__/setup-undo-fixture";
import { freezeValues } from "./load-state";
import { getMonth } from "./read.service";
import { setupEnvelopeBook } from "./setup.mutation";

const NOW = new Date("2026-11-14T15:00:00Z");
const BA = "America/Argentina/Buenos_Aires";
const CURRENCIES = ["ARS", "BRL", "NZD"];

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(NOW);
});

afterEach(() => {
	vi.useRealTimers();
});

type Rate = readonly [
	currency: string,
	type: string,
	day: string,
	rate: string,
];

/** The rates of these tests, and only these: one row per pair, as the sync keeps it. */
async function setRates(rates: readonly Rate[]) {
	await adminDb.exchangeRate.deleteMany({
		where: { currency: { in: CURRENCIES } },
	});
	for (const [currency, type, day, rate] of rates)
		await adminDb.exchangeRate.create({
			data: { date: new Date(`${day}T00:00:00Z`), currency, type, rate },
		});
}

/** A sync's rewrite of one pair's row in place: new value, same date unless a day is given. */
async function rewrite(
	currency: string,
	type: string,
	rate: string,
	day?: string,
) {
	const { count } = await adminDb.exchangeRate.updateMany({
		where: { currency, type },
		data: { rate, ...(day ? { date: new Date(`${day}T00:00:00Z`) } : {}) },
	});
	expect(count).toBe(1);
}

interface World {
	userId: string;
	bookId: string;
	dining: string;
	diningEnvelope: string;
	rent: string;
	currency: string;
	/** What envelope.undoSetup takes the budget back with. */
	restore: Parameters<typeof undoWith>[1];
	db: Awaited<ReturnType<typeof seedUser>>["db"];
}

async function world(
	o: { currency?: string; zone?: string; now?: Date; rateType?: string } = {},
): Promise<World> {
	const currency = o.currency ?? "ARS";
	const zone = o.zone ?? BA;
	vi.setSystemTime(o.now ?? NOW);
	// The setup's starting balance needs a rate for the book currency; each test then sets the rates it reads.
	await setRates([[currency, "official", "2026-10-01", "1000"]]);
	const s = await seedUser();
	await adminDb.user.update({
		where: { id: s.user.id },
		data: { homeCurrency: currency, fiscalMonthStartDay: 5, timeZone: zone },
	});
	const started = await forUser(s.user.id).apply(setupEnvelopeBook, {
		...setupInput(s),
		currency,
		timeZone: zone,
	});
	const book = await adminDb.budgetBook.findFirstOrThrow({
		where: { createdById: s.user.id },
		include: { envelopes: true },
	});
	await adminDb.bookPeriod.updateMany({
		where: { bookId: book.id },
		data: { rateType: o.rateType ?? "blue" },
	});
	return {
		userId: s.user.id,
		bookId: book.id,
		dining: s.dining,
		rent: s.rent,
		restore: started.value.restore,
		diningEnvelope: book.envelopes.find((e) => e.name === "Dining")
			?.id as string,
		currency,
		db: s.db,
	};
}

/** A row in the user's Dining category, valued through its USD value (no booked home value). */
function addRow(
	w: World,
	o: { amount: string; at: string; currency?: string; usd?: string },
) {
	const currency = o.currency ?? "USD";
	return fixtureDb.expense.create({
		data: {
			userId: w.userId,
			title: "Row",
			amount: new Prisma.Decimal(o.amount),
			currency,
			date: new Date(o.at),
			categoryId: w.dining,
			amountInUSD: new Prisma.Decimal(o.usd ?? o.amount),
			exchangeRate: new Prisma.Decimal(1),
			pricingSource: "MANUAL",
			direction: "OUT",
			entryKind: "STANDARD",
		},
	});
}

/** What Dining spent this month, in minor units of the book currency, through the figure the app shows. */
async function spent(w: World): Promise<number | null> {
	const figures = await readFigures(w.userId, ["envelope.spent"], {
		envelopeId: w.diningEnvelope,
	});
	const [money] = (figures.get("envelope.spent") as
		| Array<{ minor: number; currency: string }>
		| null
		| undefined) ?? [null];
	return money ? money.minor : null;
}

/** The frozen rows of a book as the table holds them, by value. */
async function frozen(bookId: string) {
	const rows = await adminDb.budgetRowValue.findMany({
		where: { bookId },
		orderBy: [{ minor: "asc" }, { key: "asc" }],
	});
	return rows.map((r) => ({
		key: r.key,
		minor: Number(r.minor),
		approximate: r.approximate,
		rateDate: r.rateDate?.toISOString().slice(0, 10) ?? null,
	}));
}

const month = (w: World) => getMonth(w.userId, undefined, new Date());

describe("a value frozen at first sight survives the rates being rewritten", () => {
	/**
	 * Blue 1,400 dated Oct 1 (before the row, so exact). USD 10 on Nov 6 is
	 * 10 x 1,400 = 14,000.00 = 1,400,000. The sync rewrites the same row, same
	 * date, to 1,900 (19,000.00 = 1,900,000 if read again): the row keeps its
	 * first value, and a later read adds no row. The key is the row id, its
	 * currency, amount, USD value, the book-zone date (15:00Z is Nov 6, 12:00
	 * in Buenos Aires) and the month's rate type.
	 */
	it("keeps the first value after a same-date rewrite, under the documented key", async () => {
		const w = await world();
		await setRates([["ARS", "blue", "2026-10-01", "1400"]]);
		const r = await addRow(w, { amount: "10", at: "2026-11-06T15:00:00Z" });
		expect(await spent(w)).toBe(1_400_000);
		const key = `${r.id}|USD|10|10|2026-11-06|blue`;
		expect(await frozen(w.bookId)).toEqual([
			{ key, minor: 1_400_000, approximate: false, rateDate: "2026-10-01" },
		]);

		await rewrite("ARS", "blue", "1900");
		expect(await spent(w)).toBe(1_400_000);
		expect(await spent(w)).toBe(1_400_000);
		expect(await frozen(w.bookId)).toEqual([
			{ key, minor: 1_400_000, approximate: false, rateDate: "2026-10-01" },
		]);
	});

	/**
	 * Two syncs on the day, both dated Nov 14 (today, after every row, so each
	 * row is valued at the nearest rate and flagged approximate). Sync 1: blue
	 * 1,400. Row A (Nov 6) is read: 14,000.00 = 1,400,000. Sync 2, same date:
	 * 1,600. Row A stays 1,400,000; row B (Nov 7) is first read after it:
	 * 10 x 1,600 = 16,000.00 = 1,600,000. Dining spent = 3,000,000.
	 */
	it("a second sync the same day leaves frozen rows alone, and a row first read after it freezes at the new value", async () => {
		const w = await world();
		await setRates([["ARS", "blue", "2026-11-14", "1400"]]);
		await addRow(w, { amount: "10", at: "2026-11-06T15:00:00Z" });
		expect(await spent(w)).toBe(1_400_000);

		await rewrite("ARS", "blue", "1600");
		await addRow(w, { amount: "10", at: "2026-11-07T15:00:00Z" });
		expect(await spent(w)).toBe(3_000_000);
		expect(
			(await frozen(w.bookId)).map((f) => [f.minor, f.approximate, f.rateDate]),
		).toEqual([
			[1_400_000, true, "2026-11-14"],
			[1_600_000, true, "2026-11-14"],
		]);
		expect((await month(w))?.approximate).toBe(true);
	});

	/**
	 * Blue 1,545.50 dated today, BRL 100 booked at USD 17.31: 17.31 x 1,545.50
	 * = 26,752.605, a tie. Half-even gives 26,752.60 = 2,675,260 (half-up would
	 * be 2,675,261). It is approximate (the rate is dated after the row), and
	 * the sync rewriting it to 1,600 (27,696.00 = 2,769,600) changes nothing.
	 */
	it("freezes an approximate value with its flag, half-even, and keeps both after a rewrite", async () => {
		const w = await world();
		await setRates([["ARS", "blue", "2026-11-14", "1545.5"]]);
		await addRow(w, {
			amount: "100",
			currency: "BRL",
			usd: "17.31",
			at: "2026-11-06T15:00:00Z",
		});
		expect(await spent(w)).toBe(2_675_260);
		expect(
			(await frozen(w.bookId)).map((f) => [f.minor, f.approximate, f.rateDate]),
		).toEqual([[2_675_260, true, "2026-11-14"]]);
		expect((await month(w))?.approximate).toBe(true);

		await rewrite("ARS", "blue", "1600");
		expect(await spent(w)).toBe(2_675_260);
		expect((await month(w))?.approximate).toBe(true);
		expect((await frozen(w.bookId)).map((f) => f.minor)).toEqual([2_675_260]);
	});
});

describe("an edit values the row again at today's rate", () => {
	/**
	 * Blue 1,500 dated Oct 1. USD 10 is 15,000.00 = 1,500,000. The sync
	 * rewrites blue to 1,600; the amount is edited to USD 20: 20 x 1,600 =
	 * 32,000.00 = 3,200,000 under a new key, the first key left behind. Edited
	 * back to 10 the row reads its first value, 1,500,000 and not 10 x 1,600 =
	 * 1,600,000, and no third row appears.
	 */
	it("an amount edit freezes a new value, and editing it back gets the first one", async () => {
		const w = await world();
		await setRates([["ARS", "blue", "2026-10-01", "1500"]]);
		const r = await addRow(w, { amount: "10", at: "2026-11-06T15:00:00Z" });
		expect(await spent(w)).toBe(1_500_000);

		await rewrite("ARS", "blue", "1600");
		await fixtureDb.expense.update({
			where: { id: r.id },
			data: { amount: 20, amountInUSD: 20 },
		});
		expect(await spent(w)).toBe(3_200_000);
		expect((await frozen(w.bookId)).map((f) => f.minor)).toEqual([
			1_500_000, 3_200_000,
		]);

		await fixtureDb.expense.update({
			where: { id: r.id },
			data: { amount: 10, amountInUSD: 10 },
		});
		expect(await spent(w)).toBe(1_500_000);
		expect((await frozen(w.bookId)).map((f) => f.minor)).toEqual([
			1_500_000, 3_200_000,
		]);
	});

	/**
	 * Blue 1,500 and official 1,000, both dated Oct 1. USD 10 on blue is
	 * 1,500,000. Blue is rewritten to 1,600 and the month's rate type moves to
	 * official: 10 x 1,000 = 10,000.00 = 1,000,000, a new key. Both are then
	 * rewritten (blue 1,700, official 1,100): switching back to blue reads the
	 * first blue value, 1,500,000 (not 1,700,000), and to official the first
	 * official one, 1,000,000 (not 1,100,000). Two rows in all.
	 */
	it("blue, official, blue gets the first blue value back, and official its own first", async () => {
		const w = await world();
		await setRates([
			["ARS", "blue", "2026-10-01", "1500"],
			["ARS", "official", "2026-10-01", "1000"],
		]);
		const r = await addRow(w, { amount: "10", at: "2026-11-06T15:00:00Z" });
		const periodTo = (rateType: string) =>
			adminDb.bookPeriod.updateMany({
				where: { bookId: w.bookId },
				data: { rateType },
			});
		expect(await spent(w)).toBe(1_500_000);

		await rewrite("ARS", "blue", "1600");
		await periodTo("official");
		expect(await spent(w)).toBe(1_000_000);
		expect((await frozen(w.bookId)).map((f) => f.minor)).toEqual([
			1_000_000, 1_500_000,
		]);
		expect(
			(await frozen(w.bookId)).map((f) => f.key.split("|").at(-1)),
		).toEqual(["official", "blue"]);

		await rewrite("ARS", "blue", "1700");
		await rewrite("ARS", "official", "1100");
		await periodTo("blue");
		expect(await spent(w)).toBe(1_500_000);
		await periodTo("official");
		expect(await spent(w)).toBe(1_000_000);
		const rows = await frozen(w.bookId);
		expect(rows).toHaveLength(2);
		expect(rows.every((f) => f.key.startsWith(`${r.id}|`))).toBe(true);
	});
});

describe("a rate that is missing, then arrives", () => {
	/**
	 * No ARS rate at all: the USD 10 row is left out and listed with the rate
	 * it needed (ARS blue, Nov 6), and nothing is frozen. Dining spent is the
	 * unavailable (null) while a rate is missing (figures.ts, R14), not 1,000
	 * (the 10.00 a rate of 1 would give) and not 0. When blue 1,500 (Oct 1) arrives the next
	 * read freezes 10 x 1,500 = 15,000.00 = 1,500,000, exact, and the list is
	 * empty.
	 */
	it("is null, listed and not frozen, then freezes when the rate arrives", async () => {
		const w = await world();
		await setRates([]);
		const r = await addRow(w, { amount: "10", at: "2026-11-06T15:00:00Z" });
		const before = await month(w);
		expect(before?.incomplete).toBe(true);
		expect(before?.missingRates).toEqual([
			{ currency: "ARS", rateType: "blue", date: "2026-11-06" },
		]);
		expect(await spent(w)).toBeNull();
		expect(await frozen(w.bookId)).toEqual([]);

		await setRates([["ARS", "blue", "2026-10-01", "1500"]]);
		expect(await spent(w)).toBe(1_500_000);
		const after = await month(w);
		expect(after?.incomplete).toBe(false);
		expect(after?.missingRates).toEqual([]);
		expect(await frozen(w.bookId)).toEqual([
			{
				key: `${r.id}|USD|10|10|2026-11-06|blue`,
				minor: 1_500_000,
				approximate: false,
				rateDate: "2026-10-01",
			},
		]);
	});
});

describe("a stalled rates sync", () => {
	/**
	 * The table is dated Nov 1, thirteen days before the clock: blue 1,400. A
	 * USD 10 row on Nov 10 has that rate on or before it: 14,000.00 =
	 * 1,400,000, exact, frozen against the stale table (rate date Nov 1). The
	 * sync then wakes on Nov 20 and moves the row in place to that date at
	 * 1,800: the frozen row stays, and a Nov 12 row first read now has no rate
	 * on or before it, so it freezes at the nearest, 10 x 1,800 = 18,000.00 =
	 * 1,800,000, approximate.
	 */
	it("freezes against the stale table, and a later sync moves nothing frozen", async () => {
		const w = await world();
		await setRates([["ARS", "blue", "2026-11-01", "1400"]]);
		await addRow(w, { amount: "10", at: "2026-11-10T15:00:00Z" });
		expect(await spent(w)).toBe(1_400_000);
		expect(
			(await frozen(w.bookId)).map((f) => [f.minor, f.approximate, f.rateDate]),
		).toEqual([[1_400_000, false, "2026-11-01"]]);

		vi.setSystemTime(new Date("2026-11-20T15:00:00Z"));
		await rewrite("ARS", "blue", "1800", "2026-11-20");
		await addRow(w, { amount: "10", at: "2026-11-12T15:00:00Z" });
		expect(await spent(w)).toBe(3_200_000);
		expect(
			(await frozen(w.bookId)).map((f) => [f.minor, f.approximate, f.rateDate]),
		).toEqual([
			[1_400_000, false, "2026-11-01"],
			[1_800_000, true, "2026-11-20"],
		]);
	});
});

describe("a book zone east of UTC when the sidecar rewrites rates", () => {
	/**
	 * A NZD book in Pacific/Auckland (UTC+13 in November), the clock at 09:05Z
	 * on Nov 7 (22:05 there), when the sidecar rewrites the rates dated the UTC
	 * day: NZD official 1.75 dated Nov 7.
	 *   Row A, 2026-11-06T11:30Z, is Nov 7 00:30 in Auckland: the book-zone date
	 *     is Nov 7, so the rate is on or before it. 10 x 1.75 = 17.50 NZD =
	 *     1,750, exact, rate date Nov 7. (By its UTC date, Nov 6, it would be
	 *     approximate.)
	 *   Row B, 2026-11-06T10:59Z, is Nov 6 23:59 in Auckland: the rate is after
	 *     it, so the nearest, flagged approximate: 10 x 1.75 = 1,750 now.
	 * The 09:05 rewrite of the same date to 1.80 then moves neither (a row
	 * first read after it would be 18.00 = 1,800).
	 */
	it("dates the key and the rate lookup by the book-zone day", async () => {
		const now = new Date("2026-11-07T09:05:00Z");
		const w = await world({
			currency: "NZD",
			zone: "Pacific/Auckland",
			now,
			rateType: "official",
		});
		await setRates([["NZD", "official", "2026-11-07", "1.75"]]);
		const a = await addRow(w, { amount: "10", at: "2026-11-06T11:30:00Z" });
		const b = await addRow(w, { amount: "10", at: "2026-11-06T10:59:00Z" });
		expect(await spent(w)).toBe(3_500);
		expect(await frozen(w.bookId)).toEqual(
			expect.arrayContaining([
				{
					key: `${a.id}|USD|10|10|2026-11-07|official`,
					minor: 1_750,
					approximate: false,
					rateDate: "2026-11-07",
				},
				{
					key: `${b.id}|USD|10|10|2026-11-06|official`,
					minor: 1_750,
					approximate: true,
					rateDate: "2026-11-07",
				},
			]),
		);

		await rewrite("NZD", "official", "1.8");
		expect(await spent(w)).toBe(3_500);
		const c = await addRow(w, { amount: "10", at: "2026-11-06T11:40:00Z" });
		expect(await spent(w)).toBe(5_300);
		expect(
			(await frozen(w.bookId)).find((f) => f.key.startsWith(`${c.id}|`)),
		).toMatchObject({ minor: 1_800, approximate: false });
	});
});

describe("a book taken back and started again in another currency", () => {
	/**
	 * Book A is ARS at official 1,000: USD 10 on Nov 6 freezes 10,000.00 =
	 * 1,000,000. Taking the budget back deletes the book and, by cascade, its
	 * frozen rows (the footprint ignores the table on purpose). Starting again
	 * in BRL at official 5 freezes the same expense, with the very same key
	 * (the key holds no book), at 10 x 5 = 50.00 = 5,000, not 1,000,000, and
	 * the old book's id owns no row.
	 */
	it("does not reuse the old book's value", async () => {
		const w = await world({ rateType: "official" });
		await setRates([
			["ARS", "official", "2026-10-01", "1000"],
			["BRL", "official", "2026-10-01", "5"],
		]);
		const r = await addRow(w, { amount: "10", at: "2026-11-06T15:00:00Z" });
		expect(await spent(w)).toBe(1_000_000);
		const key = `${r.id}|USD|10|10|2026-11-06|official`;
		expect((await frozen(w.bookId)).map((f) => f.key)).toEqual([key]);

		await undoWith(w.userId, w.restore);
		expect(await adminDb.budgetBook.count({ where: { id: w.bookId } })).toBe(0);
		expect(await frozen(w.bookId)).toEqual([]);

		await forUser(w.userId).apply(setupEnvelopeBook, {
			...setupInput({ rent: w.rent, dining: w.dining }),
			currency: "BRL",
			timeZone: BA,
		});
		const again = await adminDb.budgetBook.findFirstOrThrow({
			where: { createdById: w.userId },
			include: { envelopes: true },
		});
		expect(again.id).not.toBe(w.bookId);
		await adminDb.bookPeriod.updateMany({
			where: { bookId: again.id },
			data: { rateType: "official" },
		});
		const figures = await readFigures(w.userId, ["envelope.spent"], {
			envelopeId: again.envelopes.find((e) => e.name === "Dining")?.id,
		});
		expect(figures.get("envelope.spent")).toEqual([
			{ minor: 5_000, currency: "BRL" },
		]);
		expect(await frozen(again.id)).toEqual([
			{ key, minor: 5_000, approximate: false, rateDate: "2026-10-01" },
		]);
		expect(await frozen(w.bookId)).toEqual([]);
	});
});

describe("the table is write-once for the signed-in user", () => {
	/**
	 * retrospend_app holds INSERT and SELECT on budget_row_value and nothing
	 * else (prisma/grants/app-role.sql), so an edited row leaves an orphan key
	 * and a frozen value can be neither rewritten nor removed by app code. A
	 * second freeze of a taken key, with another value, is a no-op: the first
	 * insert wins.
	 */
	it("refuses an update and a delete, and a second freeze of a key keeps the first", async () => {
		const w = await world();
		await setRates([["ARS", "blue", "2026-10-01", "1500"]]);
		const r = await addRow(w, { amount: "10", at: "2026-11-06T15:00:00Z" });
		expect(await spent(w)).toBe(1_500_000);
		const key = `${r.id}|USD|10|10|2026-11-06|blue`;
		const where = { bookId_key: { bookId: w.bookId, key } };

		await expect(
			w.db.budgetRowValue.update({ where, data: { minor: 1n } }),
		).rejects.toThrow(/permission denied/);
		await expect(w.db.budgetRowValue.delete({ where })).rejects.toThrow(
			/permission denied/,
		);

		await userTransaction(adminDb, w.userId, (tx) =>
			freezeValues(tx, w.bookId, [
				{
					key,
					source: "own",
					minor: 9_999_999,
					approximate: true,
					rateDate: null,
				},
				{
					key: "other",
					source: "own",
					minor: 7,
					approximate: false,
					rateDate: null,
				},
			]),
		);
		expect(
			(await frozen(w.bookId)).map((f) => [f.key, f.minor, f.approximate]),
		).toEqual([
			["other", 7, false],
			[key, 1_500_000, false],
		]);
	});
});
