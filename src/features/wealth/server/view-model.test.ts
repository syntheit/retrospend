import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { buildWealthView } = await import("./view-model");
type Input = Parameters<typeof buildWealthView>[0];

const updatedAt = new Date("2026-10-20T15:00:00Z");
const asset = (
	a: Partial<Input["dashboard"]["assets"][number]> &
		Pick<Input["dashboard"]["assets"][number], "id" | "type" | "currency">,
) => ({
	name: a.id,
	balance: 0,
	balanceInTargetCurrency: 0,
	exchangeRate: null,
	exchangeRateType: null,
	isLiquid: false,
	interestRate: null,
	rateMissing: false,
	updatedAt,
	version: 0,
	storedBalance: "0",
	...a,
});

// Hand-built: ARS home, USD at 1,450 ARS. Assets 1,840,000 + 3,407,500
// (USD 2,350) + 4,200,000 = 9,447,500; the card owes 486,000; CLP has no rate.
const input: Input = {
	home: "ARS",
	today: "2026-10-22",
	averageMonthlySpend: 600000,
	ratesUpdated: "2026-10-22",
	hideAmounts: false,
	rateTypes: { ARS: ["blue", "official"], USD: [] },
	dashboard: {
		totalNetWorth: 8961500,
		totalLiquidAssets: 5247500,
		history: [
			{ date: "2026-08-01", amount: 8000000 },
			{ date: "2026-09-01", amount: 8500000 },
			{ date: "2026-10-01", amount: 8700000 },
			{ date: "2026-10-22", amount: 8961500 },
		],
		assets: [
			asset({
				id: "galicia",
				type: "CASH",
				currency: "ARS",
				balance: 1840000,
				balanceInTargetCurrency: 1840000,
				exchangeRateType: "official",
				isLiquid: true,
			}),
			asset({
				id: "wise",
				type: "CASH",
				currency: "USD",
				balance: 2350,
				balanceInTargetCurrency: 3407500,
				isLiquid: true,
			}),
			asset({
				id: "fci",
				type: "INVESTMENT",
				currency: "ARS",
				balance: 4200000,
				balanceInTargetCurrency: 4200000,
			}),
			asset({
				id: "visa",
				type: "LIABILITY_CREDIT_CARD",
				currency: "ARS",
				balance: -486000,
				balanceInTargetCurrency: -486000,
				interestRate: 118,
			}),
			asset({
				id: "clp",
				type: "CASH",
				currency: "CLP",
				balance: 1000,
				rateMissing: true,
				isLiquid: true,
			}),
		],
		closedAssets: [
			{
				id: "old",
				name: "Old loan",
				type: "LIABILITY_LOAN",
				currency: "USD",
				balance: 100,
				closedAt: new Date("2026-10-10T12:00:00Z"),
			},
		],
	},
};

describe("buildWealthView", () => {
	const view = buildWealthView(input);
	const ars = (minor: number) => ({ minor, currency: "ARS" });

	it("converts the headline numbers once, to minor units", () => {
		expect(view.netWorth).toEqual(ars(896150000));
		expect(view.liquid).toEqual(ars(524750000));
		// 461,500 on 8,500,000 is 5.429%.
		expect(view.change30).toEqual({ amount: ars(46150000), basis: 543 });
	});

	it("groups accounts and leaves a missing rate out of the total", () => {
		expect(view.groups.map((g) => [g.key, g.total.minor])).toEqual([
			["cash", 524750000],
			["investments", 420000000],
			["liabilities", -48600000],
		]);
		const cash = view.groups[0]?.accounts ?? [];
		expect(cash.find((a) => a.id === "clp")?.home).toBeNull();
		expect(cash.find((a) => a.id === "wise")?.home).toEqual(ars(340750000));
		expect(cash.find((a) => a.id === "galicia")?.home).toBeUndefined();
		expect(view.missingRates).toBe(1);
	});

	it("reads a liability as negative whatever sign it was stored with", () => {
		const visa = view.groups[2]?.accounts[0];
		expect(visa?.amount).toEqual(ars(-48600000));
		expect(visa?.apr).toBe(118);
		expect(view.closed[0]).toMatchObject({
			amount: { minor: -10000, currency: "USD" },
			closedOn: "2026-10-10",
		});
	});

	it("shares in hundredths of a percent, largest first", () => {
		expect(view.allocation).toEqual([
			{ key: "cash", value: ars(524750000), share: 5554, series: 1 },
			{ key: "investments", value: ars(420000000), share: 4446, series: 2 },
		]);
		expect(view.breakdown.byCurrency.map((s) => [s.key, s.share])).toEqual([
			["ARS", 6393],
			["USD", 3607],
		]);
		expect(view.breakdown.byLiquidity.map((s) => [s.key, s.share])).toEqual([
			["liquid", 5554],
			["illiquid", 4446],
		]);
	});

	/** The part of the series a range shows. */
	const part = (v: typeof view, range: keyof typeof view.ranges) =>
		v.series.filter((p) => p.date >= v.ranges[range].from);

	it("one point per day, the balance held that day", () => {
		const m = part(view, "1M").map((p) => [p.date, p.value?.minor ?? null]);
		// 2026-09-22 to 2026-10-22, both ends in: 31 days.
		expect(m).toHaveLength(31);
		expect(m[0]).toEqual(["2026-09-22", 850000000]);
		expect(m[8]).toEqual(["2026-09-30", 850000000]);
		expect(m[9]).toEqual(["2026-10-01", 870000000]);
		expect(m[29]).toEqual(["2026-10-21", 870000000]);
		expect(m[30]).toEqual(["2026-10-22", 896150000]);
	});

	it("days before the first balance are gaps, so the axis keeps its length", () => {
		const q = part(view, "3M");
		// 91 days back is 2026-07-23: 92 days in all, 9 of them before 2026-08-01.
		expect(q).toHaveLength(92);
		expect(q[0]).toEqual({ date: "2026-07-23", value: null });
		expect(q[8]?.value).toBeNull();
		expect(q[9]).toEqual({ date: "2026-08-01", value: ars(800000000) });
		expect(part(view, "6M")).toHaveLength(183);
	});

	it("1Y and 3Y: one point a day, ending today", () => {
		const y = part(view, "1Y");
		// 2025-10-22 to 2026-10-22: 366 days.
		expect(y).toHaveLength(366);
		expect(y[0]?.date).toBe("2025-10-22");
		expect(y.at(-1)).toEqual({ date: "2026-10-22", value: ars(896150000) });
		// 2026-08-01 is day 283 of the year shown (Oct 22 + 283 days).
		expect(y[282]?.value).toBeNull();
		expect(y[283]).toEqual({ date: "2026-08-01", value: ars(800000000) });
		expect(y[284]).toEqual({ date: "2026-08-02", value: ars(800000000) });
		// 1095 days back is 2023-10-23 (2024 has Feb 29): 1096 days, the whole series.
		expect(view.ranges["3Y"].from).toBe("2023-10-23");
		expect(part(view, "3Y")).toHaveLength(1096);
		expect(view.series).toHaveLength(1096);
		for (let i = 1; i < view.series.length; i++) {
			const gap =
				Date.parse(view.series[i]?.date ?? "") -
				Date.parse(view.series[i - 1]?.date ?? "");
			expect(gap).toBe(86_400_000);
		}
	});

	it("All starts at the first balance", () => {
		expect(view.ranges.All.from).toBe("2026-08-01");
		expect(part(view, "All")).toHaveLength(83);
	});

	it("each range's change is from its first day, or its first balance", () => {
		const c = (r: keyof typeof view.ranges) => view.ranges[r].change;
		// 461,500 on 8,500,000 is 5.429%.
		expect(c("1M")).toEqual({
			amount: ars(46150000),
			basis: 543,
			since: "2026-09-22",
		});
		// History starts 2026-08-01, inside 3M: 961,500 on 8,000,000 is 12.01875%.
		const sinceFirst = {
			amount: ars(96150000),
			basis: 1202,
			since: "2026-08-01",
		};
		expect(c("3M")).toEqual(sinceFirst);
		expect(c("6M")).toEqual(sinceFirst);
		expect(c("1Y")).toEqual(sinceFirst);
		expect(c("3Y")).toEqual(sinceFirst);
		expect(c("All")).toEqual(sinceFirst);
	});

	it("history older than 3Y: the series and All reach back to it", () => {
		const v = buildWealthView({
			...input,
			dashboard: {
				...input.dashboard,
				history: [
					{ date: "2020-01-10", amount: 100000 },
					{ date: "2026-10-22", amount: 8961500 },
				],
			},
		});
		expect(v.series[0]).toEqual({ date: "2020-01-10", value: ars(10000000) });
		expect(v.ranges.All.from).toBe("2020-01-10");
		// 8,861,500 on 100,000 is 8861.5%; 3Y holds the 2020 balance on its first day.
		const since2020 = { amount: ars(886150000), basis: 886150 };
		expect(v.ranges.All.change).toEqual({ ...since2020, since: "2020-01-10" });
		expect(v.ranges["3Y"].change).toEqual({
			...since2020,
			since: "2023-10-23",
		});
		expect(v.change30).toEqual(since2020);
	});

	it("runway: liquid assets over the average month, one decimal", () => {
		expect(view.runway).toEqual({ months: 8.7, monthly: ars(60000000) });
	});

	it("only a foreign currency carries rate types", () => {
		const galicia = view.groups[0]?.accounts[0];
		expect(galicia?.rateType).toBeNull();
		expect(galicia?.rateTypes).toEqual([]);
	});

	it("carries the stored rate type and a custom rate as typed", () => {
		const v = buildWealthView({
			...input,
			dashboard: {
				...input.dashboard,
				assets: [
					asset({
						id: "eur",
						type: "CASH",
						currency: "EUR",
						balance: 100,
						balanceInTargetCurrency: 150000,
						exchangeRate: { toString: () => "0.92" },
						exchangeRateType: "custom",
					}),
					asset({
						id: "usd",
						type: "CASH",
						currency: "USD",
						balance: 5,
						balanceInTargetCurrency: 7250,
						exchangeRate: { toString: () => "1" },
						exchangeRateType: "official",
					}),
				],
			},
		});
		const [eur, usd] = v.groups[0]?.accounts ?? [];
		expect(eur?.valuation).toEqual({ type: "custom", customRate: "0.92" });
		// A table rate is looked up again on save, so only its type travels.
		expect(usd?.valuation).toEqual({ type: "official", customRate: null });
	});

	it("passes an account's icon on, and drops one the app cannot draw", () => {
		const v = buildWealthView({
			...input,
			dashboard: {
				...input.dashboard,
				assets: [
					asset({
						id: "a",
						type: "CASH",
						currency: "ARS",
						balance: 1,
						balanceInTargetCurrency: 1,
						iconKind: "BRAND",
						iconValue: "revolut",
					}),
					asset({
						id: "b",
						type: "CASH",
						currency: "ARS",
						balance: 1,
						balanceInTargetCurrency: 1,
						iconKind: "IMAGE",
						iconValue: "accounts/b-1730000000000.webp",
					}),
					asset({
						id: "c",
						type: "CASH",
						currency: "ARS",
						balance: 1,
						balanceInTargetCurrency: 1,
						iconKind: "BRAND",
						iconValue: "removed-brand",
					}),
				],
			},
		});
		const [a, b, c] = v.groups[0]?.accounts ?? [];
		expect(a?.icon).toEqual({ kind: "BRAND", value: "revolut" });
		expect(b?.icon).toEqual({
			kind: "IMAGE",
			value: "/api/images/accounts/b-1730000000000.webp",
		});
		expect(c?.icon).toBeNull();
	});

	const withHistory = (history: Input["dashboard"]["history"]) =>
		buildWealthView({ ...input, dashboard: { ...input.dashboard, history } });

	it("no balance before today: no change in any range", () => {
		const v = withHistory([{ date: "2026-10-22", amount: 8961500 }]);
		expect(v.change30).toBeNull();
		for (const r of Object.values(v.ranges)) expect(r.change).toBeNull();
	});

	it("history younger than 30 days: 1M is since its first balance, no 30-day change", () => {
		const v = withHistory([
			{ date: "2026-10-10", amount: 8900000 },
			{ date: "2026-10-22", amount: 8961500 },
		]);
		// 61,500 on 8,900,000 is 0.691%.
		expect(v.ranges["1M"].change).toEqual({
			amount: ars(6150000),
			basis: 69,
			since: "2026-10-10",
		});
		expect(v.change30).toBeNull();
	});

	it("a gap on the first day: the change is from the first day with a value", () => {
		const v = withHistory([
			{ date: "2026-09-01", amount: null },
			{ date: "2026-10-01", amount: 8700000 },
			{ date: "2026-10-22", amount: 8961500 },
		]);
		// 261,500 on 8,700,000 is 3.0057%.
		expect(v.ranges["1M"].change).toEqual({
			amount: ars(26150000),
			basis: 301,
			since: "2026-10-01",
		});
		expect(v.change30).toBeNull();
	});

	it("from zero there is no percent; from a debt it is over the debt's size", () => {
		const zero = withHistory([
			{ date: "2026-09-01", amount: 0 },
			{ date: "2026-10-22", amount: 8961500 },
		]);
		expect(zero.change30).toEqual({ amount: ars(896150000), basis: null });
		const debt = withHistory([
			{ date: "2026-09-01", amount: -1000000 },
			{ date: "2026-10-22", amount: 8961500 },
		]);
		// 9,961,500 on |-1,000,000| is 996.15%.
		expect(debt.change30).toEqual({ amount: ars(996150000), basis: 99615 });
	});
});

// ARS home, USD at 1,450 ARS. Cash is overdrawn: Galicia -100,000 ARS, Wise
// -50 USD (-72,500 ARS), CLP -1,000 with no rate. Investments 4,200,000 and
// crypto 50,000 are above zero. Cash group: -172,500 (CLP left out).
const overdrawn: Input = {
	...input,
	dashboard: {
		...input.dashboard,
		// 4,200,000 + 50,000 - 172,500 = 4,077,500; liquid is the cash, -172,500.
		totalNetWorth: 4077500,
		totalLiquidAssets: -172500,
		assets: [
			asset({
				id: "galicia",
				type: "CASH",
				currency: "ARS",
				balance: -100000,
				balanceInTargetCurrency: -100000,
				isLiquid: true,
			}),
			asset({
				id: "wise",
				type: "CASH",
				currency: "USD",
				balance: -50,
				balanceInTargetCurrency: -72500,
				isLiquid: true,
			}),
			asset({
				id: "fci",
				type: "INVESTMENT",
				currency: "ARS",
				balance: 4200000,
				balanceInTargetCurrency: 4200000,
			}),
			asset({
				id: "coins",
				type: "CRYPTO",
				currency: "ARS",
				balance: 50000,
				balanceInTargetCurrency: 50000,
			}),
			asset({
				id: "clp",
				type: "CASH",
				currency: "CLP",
				balance: -1000,
				rateMissing: true,
				isLiquid: true,
			}),
		],
	},
};

describe("buildWealthView with an overdrawn account", () => {
	const view = buildWealthView(overdrawn);
	const ars = (minor: number) => ({ minor, currency: "ARS" });

	it("a group at or below zero is no slice: the shares are of the slices", () => {
		// 4,200,000 of 4,250,000 is 98.8235%, 50,000 of 4,250,000 is 1.1765%.
		expect(view.allocation).toEqual([
			{ key: "investments", value: ars(420000000), share: 9882, series: 1 },
			{ key: "crypto", value: ars(5000000), share: 118, series: 2 },
		]);
		expect(view.allocation.reduce((sum, s) => sum + s.share, 0)).toBe(10000);
	});

	it("by currency and by liquidity, only what is above zero is a slice", () => {
		// ARS holds -100,000 + 4,200,000 + 50,000; USD is -72,500 and left out.
		expect(view.breakdown.byCurrency).toEqual([
			{ key: "ARS", value: ars(415000000), share: 10000 },
		]);
		// Liquid is -172,500: not a slice. Illiquid is everything else.
		expect(view.breakdown.byLiquidity).toEqual([
			{ key: "illiquid", value: ars(425000000), share: 10000 },
		]);
	});

	it("net worth and liquid keep every account; the runway has nothing to run on", () => {
		expect(view.netWorth).toEqual(ars(407750000));
		expect(view.liquid).toEqual(ars(-17250000));
		expect(view.runway).toBeNull();
	});

	it("an overdrawn group keeps a color slot, after the groups above zero", () => {
		expect(view.groups.map((g) => [g.key, g.total.minor, g.series])).toEqual([
			["cash", -17250000, 3],
			["investments", 420000000, 1],
			["crypto", 5000000, 2],
		]);
	});

	it("a foreign negative asset with no rate is left out and counted", () => {
		const cash = view.groups[0];
		expect(cash?.accounts.find((a) => a.id === "clp")?.home).toBeNull();
		expect(cash?.total).toEqual(ars(-17250000));
		expect(view.missingRates).toBe(1);
	});

	it("a liability never takes a slot", () => {
		const withCard = buildWealthView(input);
		expect(
			withCard.groups.find((g) => g.key === "liabilities")?.series,
		).toBeUndefined();
	});
});
