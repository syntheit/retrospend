/**
 * The Valuer's freezing rules, pinned before the frozen values move off the
 * server (slice-sealed-frozen-values.md, PR0). Pure: a hand-made rate table
 * stands in for the loader's rate book, and "freezing" is the caller feeding
 * `fresh` back as the `frozen` map of the next valuer, as the server does
 * through budget_row_value. It also pins the frozen key's row id parser and the
 * source of each fresh value (own, share or splitEvent), which the sealing of own
 * rows depends on; the server's own-row SQL filter is held to the parser by
 * sync/budget-block.frozen-owner.pg.test.ts.
 *
 * Setting: an ARS book valued at blue, one rate row per pair as the sync
 * keeps it. Values are ARS minor units (2 decimals), derived by hand:
 *   USD 10 at 1,500                   = 15,000.00 = 1,500,000
 *   USD 12.34 at 1,545.50             = 19,071.47 = 1,907,147
 *   17.31 USD at 1,545.50             = 26,752.605, a tie: half-even gives
 *                                       26,752.60 = 2,675,260 (half-up would
 *                                       give 2,675,261)
 */
import { describe, expect, it } from "vitest";
import { dec } from "../precise-decimal";
import {
	activityEntries,
	type ExpenseRow,
	moneyInEntries,
	type ShareRow,
	type ValuedRow,
} from "./entries";
import { splitEvents } from "./split-events";
import type { IsoDate } from "./types";
import {
	type FrozenSource,
	type FrozenValue,
	frozenKey,
	rowIdOfFrozenKey,
	Valuer,
} from "./valuer";

type Table = Record<string, { date: IsoDate; rate: string }>;

const PERIODS = [{ fromMonth: 202611, startDay: 1 }];

/** A rate table keyed "CCY|type": the on-or-before lookup, and the nearest one the Valuer falls back to. */
function valuerOver(
	table: Table,
	o: {
		book?: string;
		rateType?: string;
		tz?: string;
		frozen?: ReadonlyMap<string, FrozenValue>;
	} = {},
) {
	const at = (c: string, t: string) => table[`${c}|${t}`];
	return new Valuer(
		{
			bookCurrency: o.book ?? "ARS",
			periods: [
				{ fromMonth: 202611, startDay: 1, rateType: o.rateType ?? "blue" },
			],
			defaultRateType: o.rateType ?? "blue",
			usdRate: (c, t, d) => {
				const r = at(c, t);
				return r && r.date <= d ? r.rate : null;
			},
		},
		o.tz ?? "UTC",
		PERIODS,
		o.frozen,
		{
			usdRate: (c, t) => at(c, t)?.rate ?? null,
			rateDate: (c, t) => at(c, t)?.date ?? null,
		},
	);
}

const usd = (id: string, amount: string): ValuedRow => ({
	id,
	amount: dec(amount),
	currency: "USD",
	amountInUSD: dec(amount),
});

const DAY = "2026-11-06";
const MONTH = 202611;
const blue = (rate: string, date = "2026-10-01"): Table => ({
	"ARS|blue": { date, rate },
});

/** What a loader keeps from a valuer's fresh values: the next valuer's frozen map. */
const keptFrom = (v: Valuer, into = new Map<string, FrozenValue>()) => {
	for (const f of v.fresh)
		if (!into.has(f.key))
			into.set(f.key, { minor: f.minor, approximate: f.approximate });
	return into;
};

describe("frozenKey", () => {
	it("is id, currency, amount, USD value, book-zone date and rate type, in that order", () => {
		const r: ValuedRow = {
			id: "r1",
			amount: dec("12.50"),
			currency: "BRL",
			amountInUSD: dec("2.5"),
		};
		expect(frozenKey(r, "2026-11-06", "blue")).toBe(
			"r1|BRL|12.5|2.5|2026-11-06|blue",
		);
	});

	it("holds an empty USD value as an empty part, not 0", () => {
		const r: ValuedRow = {
			id: "r1",
			amount: dec("10"),
			currency: "EUR",
			amountInUSD: null,
		};
		expect(frozenKey(r, "2026-11-06", "official")).toBe(
			"r1|EUR|10||2026-11-06|official",
		);
	});

	it("differs for each of the six things a value depends on", () => {
		const base = usd("r1", "10");
		const key = frozenKey(base, DAY, "blue");
		const others = [
			frozenKey({ ...base, id: "r2" }, DAY, "blue"),
			frozenKey({ ...base, currency: "EUR" }, DAY, "blue"),
			frozenKey({ ...base, amount: dec("11") }, DAY, "blue"),
			frozenKey({ ...base, amountInUSD: dec("11") }, DAY, "blue"),
			frozenKey(base, "2026-11-07", "blue"),
			frozenKey(base, DAY, "official"),
		];
		expect(new Set([key, ...others]).size).toBe(7);
	});
});

describe("a foreign row is valued once and frozen at first sight", () => {
	it("hands the first value back with its key, flag and rate date", () => {
		const v = valuerOver(blue("1500"));
		const row = usd("r1", "10");
		expect(v.value(row, DAY, MONTH, "own")).toBe(1_500_000);
		expect(v.fresh).toEqual([
			{
				key: "r1|USD|10|10|2026-11-06|blue",
				source: "own",
				minor: 1_500_000,
				approximate: false,
				rateDate: "2026-10-01",
			},
		]);
	});

	it("keeps the first value when the rate is rewritten in place, and has nothing new to freeze", () => {
		const row = usd("r1", "10");
		const first = valuerOver(blue("1500"));
		first.value(row, DAY, MONTH, "own");
		// The same rate row, same date, rewritten to 1,900: 19,000.00 if it were read again.
		const second = valuerOver(blue("1900"), { frozen: keptFrom(first) });
		expect(second.value(row, DAY, MONTH, "own")).toBe(1_500_000);
		expect(second.fresh).toEqual([]);
		// A row first read now is valued at the rewritten rate: first wins, per row.
		expect(second.value(usd("r2", "10"), DAY, MONTH, "own")).toBe(1_900_000);
		expect(second.fresh.map((f) => f.key)).toEqual([
			"r2|USD|10|10|2026-11-06|blue",
		]);
	});

	it("values an edited amount at today's rate under a new key, and the undo gets the first value back", () => {
		const first = valuerOver(blue("1500"));
		first.value(usd("r1", "10"), DAY, MONTH, "own");
		const kept = keptFrom(first);
		// Edited to 20 after a rewrite to 1,600: 32,000.00.
		const edited = valuerOver(blue("1600"), { frozen: kept });
		expect(edited.value(usd("r1", "20"), DAY, MONTH, "own")).toBe(3_200_000);
		keptFrom(edited, kept);
		expect(kept.size).toBe(2);
		// Back to 10: the orphan key is still there, 1,500,000 and not 1,600,000.
		const undone = valuerOver(blue("1600"), { frozen: kept });
		expect(undone.value(usd("r1", "10"), DAY, MONTH, "own")).toBe(1_500_000);
		expect(undone.fresh).toEqual([]);
	});

	it("values a changed USD value or date again, each its own key", () => {
		// A BRL 50 row booked at USD 10: its book value goes through the USD value.
		const brl: ValuedRow = {
			id: "r1",
			amount: dec("50"),
			currency: "BRL",
			amountInUSD: dec("10"),
		};
		const first = valuerOver(blue("1500"));
		expect(first.value(brl, DAY, MONTH, "own")).toBe(1_500_000);
		const v = valuerOver(blue("1600"), { frozen: keptFrom(first) });
		// USD 11 at 1,600 = 17,600.00, not the frozen 15,000.00.
		expect(v.value({ ...brl, amountInUSD: dec("11") }, DAY, MONTH, "own")).toBe(
			1_760_000,
		);
		// A new date is a new key too: 10 x 1,600 = 16,000.00.
		expect(v.value(brl, "2026-11-07", MONTH, "own")).toBe(1_600_000);
		expect(v.fresh).toHaveLength(2);
	});

	it("takes each rate type's own value, and blue, official, blue gets the first blue back", () => {
		const row = usd("r1", "10");
		const kept = new Map<string, FrozenValue>();
		const table = (b: string, o: string): Table => ({
			"ARS|blue": { date: "2026-10-01", rate: b },
			"ARS|official": { date: "2026-10-01", rate: o },
		});
		const onBlue = valuerOver(table("1500", "1000"), { frozen: kept });
		expect(onBlue.value(row, DAY, MONTH, "own")).toBe(1_500_000);
		keptFrom(onBlue, kept);
		const onOfficial = valuerOver(table("1600", "1000"), {
			rateType: "official",
			frozen: kept,
		});
		expect(onOfficial.value(row, DAY, MONTH, "own")).toBe(1_000_000);
		keptFrom(onOfficial, kept);
		// Both rewritten; blue again and official again each read their first value.
		const later = table("1700", "1100");
		const backToBlue = valuerOver(later, { frozen: kept });
		expect(backToBlue.value(row, DAY, MONTH, "own")).toBe(1_500_000);
		const backToOfficial = valuerOver(later, {
			rateType: "official",
			frozen: kept,
		});
		expect(backToOfficial.value(row, DAY, MONTH, "own")).toBe(1_000_000);
		expect(kept.size).toBe(2);
		expect(backToBlue.fresh).toEqual([]);
		expect(backToOfficial.fresh).toEqual([]);
	});
});

describe("what is never frozen", () => {
	it("a row in the book currency counts as entered", () => {
		const v = valuerOver(blue("1500"));
		const own: ValuedRow = {
			id: "r1",
			amount: dec("30000"),
			currency: "ARS",
			amountInUSD: dec("20"),
		};
		expect(v.value(own, DAY, MONTH, "own")).toBe(3_000_000);
		expect(v.fresh).toEqual([]);
	});

	it("a home value booked at save in the book currency is used as booked", () => {
		const v = valuerOver(blue("1500"));
		const booked: ValuedRow = {
			...usd("r1", "10"),
			homeCurrency: "ARS",
			homeAmount: dec("14500"),
		};
		expect(v.value(booked, DAY, MONTH, "own")).toBe(1_450_000);
		expect(v.fresh).toEqual([]);
	});

	it("a home value booked in another currency is ignored, the row is valued at the rate", () => {
		const v = valuerOver(blue("1500"));
		const booked: ValuedRow = {
			...usd("r1", "10"),
			homeCurrency: "MDL",
			homeAmount: dec("180"),
		};
		expect(v.value(booked, DAY, MONTH, "own")).toBe(1_500_000);
		expect(v.fresh).toHaveLength(1);
	});
});

describe("a rate that is not exact", () => {
	// One rate row per pair dated "today" (Nov 14): after a Nov 6 row, so it is the nearest.
	it("freezes at the nearest rate, flagged approximate and listed", () => {
		const v = valuerOver(blue("1545.5", "2026-11-14"));
		expect(v.value(usd("r1", "12.34"), DAY, MONTH, "own")).toBe(1_907_147);
		expect(v.fresh).toEqual([
			{
				key: "r1|USD|12.34|12.34|2026-11-06|blue",
				source: "own",
				minor: 1_907_147,
				approximate: true,
				rateDate: "2026-11-14",
			},
		]);
		expect(v.approximate).toEqual([{ rowId: "r1", date: DAY }]);
		expect(v.missingRates).toEqual([]);
	});

	it("keeps the flag and the value when read again after a same-day sync", () => {
		const first = valuerOver(blue("1545.5", "2026-11-14"));
		first.value(usd("r1", "12.34"), DAY, MONTH, "own");
		const second = valuerOver(blue("1600", "2026-11-14"), {
			frozen: keptFrom(first),
		});
		expect(second.value(usd("r1", "12.34"), DAY, MONTH, "own")).toBe(1_907_147);
		expect(second.approximate).toEqual([{ rowId: "r1", date: DAY }]);
		expect(second.fresh).toEqual([]);
	});

	it("rounds a tie half-even, to the even minor unit", () => {
		const v = valuerOver(blue("1545.5"));
		const row: ValuedRow = {
			id: "r1",
			amount: dec("100"),
			currency: "BRL",
			amountInUSD: dec("17.31"),
		};
		expect(v.value(row, DAY, MONTH, "own")).toBe(2_675_260);
	});

	it("a missing rate is null and listed, never 1, and nothing is frozen", () => {
		const v = valuerOver({});
		const row = usd("r1", "10");
		expect(v.value(row, DAY, MONTH, "own")).toBeNull();
		expect(v.missingRates).toEqual([
			{ currency: "ARS", rateType: "blue", date: DAY, rowId: "r1" },
		]);
		expect(v.fresh).toEqual([]);
		expect(v.approximate).toEqual([]);
	});

	it("freezes the row when the rate arrives later", () => {
		const row = usd("r1", "10");
		const before = valuerOver({});
		expect(before.value(row, DAY, MONTH, "own")).toBeNull();
		const after = valuerOver(blue("1500"), { frozen: keptFrom(before) });
		expect(after.value(row, DAY, MONTH, "own")).toBe(1_500_000);
		expect(after.fresh.map((f) => f.minor)).toEqual([1_500_000]);
		expect(after.missingRates).toEqual([]);
	});

	it("a row with no USD value is missing for its own currency, not valued", () => {
		const v = valuerOver(blue("1500"));
		const row: ValuedRow = {
			id: "r1",
			amount: dec("10"),
			currency: "EUR",
			amountInUSD: null,
		};
		expect(v.value(row, DAY, MONTH, "own")).toBeNull();
		expect(v.missingRates).toEqual([
			{ currency: "EUR", rateType: null, date: DAY, rowId: "r1" },
		]);
		expect(v.fresh).toEqual([]);
	});
});

describe("the date in the key is the book-zone date", () => {
	// The sidecar rewrites exchange_rate about 09:05 UTC, dated the UTC day.
	// Pacific/Auckland is UTC+13 in November.
	const INSTANT = new Date("2026-11-06T11:30:00Z");

	it("dates an instant by the zone the book keeps", () => {
		const east = valuerOver({}, { tz: "Pacific/Auckland" });
		expect(east.dated(INSTANT).date).toBe("2026-11-07");
		const utc = valuerOver({}, { tz: "UTC" });
		expect(utc.dated(INSTANT).date).toBe("2026-11-06");
	});

	it("keys and values a row by that date: a rate dated Nov 7 is on or before an Auckland Nov 7 row", () => {
		const table: Table = {
			"NZD|official": { date: "2026-11-07", rate: "1.75" },
		};
		const v = valuerOver(table, {
			book: "NZD",
			rateType: "official",
			tz: "Pacific/Auckland",
		});
		const { date, month } = v.dated(INSTANT);
		// 10 USD at 1.75 = 17.50 NZD = 1,750 minor, exact.
		expect(v.value(usd("r1", "10"), date, month, "own")).toBe(1750);
		expect(v.fresh).toEqual([
			{
				key: "r1|USD|10|10|2026-11-07|official",
				source: "own",
				minor: 1750,
				approximate: false,
				rateDate: "2026-11-07",
			},
		]);
		// The same instant read in UTC is Nov 6: before the rate, so approximate.
		const utc = valuerOver(table, {
			book: "NZD",
			rateType: "official",
			tz: "UTC",
		});
		const u = utc.dated(INSTANT);
		expect(utc.value(usd("r1", "10"), u.date, u.month, "own")).toBe(1750);
		expect(utc.fresh[0]?.approximate).toBe(true);
	});
});

describe("a book in USD", () => {
	it("freezes a foreign row at its USD value with no rate date", () => {
		const v = valuerOver({}, { book: "USD", rateType: "official" });
		const row: ValuedRow = {
			id: "r1",
			amount: dec("9"),
			currency: "EUR",
			amountInUSD: dec("10"),
		};
		expect(v.value(row, DAY, MONTH, "own")).toBe(1000);
		expect(v.fresh).toEqual([
			{
				key: "r1|EUR|9|10|2026-11-06|official",
				source: "own",
				minor: 1000,
				approximate: false,
				rateDate: null,
			},
		]);
	});
});

/** An expense row of the caller's, a USD 10 on Nov 6, for the entry functions. */
const expense = (id: string): ExpenseRow => ({
	...usd(id, "10"),
	date: new Date("2026-11-06T15:00:00Z"),
	categoryId: null,
	recurringTemplateId: null,
	direction: "OUT",
	entryKind: "STANDARD",
});

describe("rowIdOfFrozenKey", () => {
	it("is the id the key was made from, for ids of every shape the app makes", () => {
		for (const id of [
			"clx9a8b7c6d5e4f3g2h1i0j9k",
			"0c5b3f0e-8f7a-4f3e-b1c0-aabbccddeeff",
			"e1",
			"A_b-9",
		]) {
			const key = frozenKey(usd(id, "10"), "2026-11-06", "blue");
			expect(rowIdOfFrozenKey(key)).toBe(id);
		}
	});

	it("reads up to the first bar, so an id with a bar in it reads short, as the SQL does", () => {
		const key = frozenKey(usd("a|b", "10"), "2026-11-06", "blue");
		expect(rowIdOfFrozenKey(key)).toBe("a");
		expect(rowIdOfFrozenKey("")).toBe("");
		expect(rowIdOfFrozenKey("plain")).toBe("plain");
		expect(rowIdOfFrozenKey("|x")).toBe("");
	});
});

describe("the source of a fresh value", () => {
	it("is whatever the caller says, per call", () => {
		const v = valuerOver(blue("1500"));
		const sources: FrozenSource[] = ["own", "share", "splitEvent"];
		for (const source of sources) {
			v.value(usd(`row-${source}`, "10"), "2026-11-06", 202611, source);
		}
		expect(v.fresh.map((f) => [rowIdOfFrozenKey(f.key), f.source])).toEqual([
			["row-own", "own"],
			["row-share", "share"],
			["row-splitEvent", "splitEvent"],
		]);
	});

	it("is own for spending, refunds and money in, share for a share, splitEvent for a split event", () => {
		const v = valuerOver(blue("1500"));
		const share: ShareRow = {
			id: "part-1",
			shareAmount: dec("5"),
			verificationStatus: "ACCEPTED",
			transaction: {
				currency: "USD",
				date: new Date("2026-11-07T15:00:00Z"),
				categoryId: null,
				exchangeRate: null,
				projectId: null,
				category: null,
			},
		};
		activityEntries(
			{
				spending: [expense("spent")],
				refunds: [expense("refunded")],
				shares: [share],
				shareRate: () => "1",
			},
			v,
			{ categoryOf: () => null, envelopeOf: () => null },
		);
		moneyInEntries([{ ...expense("income"), direction: "IN" }], v);
		splitEvents(
			{
				fronts: [
					{
						id: "front-1",
						participantType: "guest",
						participantId: "sam",
						shareAmount: dec("5"),
						verificationStatus: "ACCEPTED",
						transaction: {
							id: "t1",
							currency: "USD",
							date: new Date("2026-11-08T15:00:00Z"),
							exchangeRate: null,
							projectId: null,
							paidByType: "user",
							paidById: "me",
						},
					},
				],
				mine: [],
				settlements: [],
			},
			{
				valuer: v,
				key: (r) => `${r.participantType}:${r.participantId}`,
				me: "user:me",
				notInBudget: new Set(),
				rate: () => null,
			},
		);
		expect(
			Object.fromEntries(
				v.fresh.map((f) => [rowIdOfFrozenKey(f.key), f.source]),
			),
		).toEqual({
			spent: "own",
			refunded: "own",
			income: "own",
			"part-1": "share",
			"front-1": "splitEvent",
		});
	});
});
