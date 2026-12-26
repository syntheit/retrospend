import "server-only";

import { type Money, subtractMoney } from "@retrospend/domain/money-minor";
import { CUSTOM_RATE_TYPE } from "@retrospend/domain/rate-booking";
import type { AccountKind } from "~/components/rows/types";
import { type AccountIconKind, iconOf } from "~/lib/account-icons";
import {
	type AssetTypeKey,
	type GroupKey,
	RANGES,
	type WealthAccount,
	type WealthChange,
	type WealthGroup,
	type WealthPoint,
	type WealthRange,
	type WealthRangeView,
	type WealthShare,
	type WealthView,
} from "../types";
import { moneyFromMajor, owing, shareOf, sumMoney } from "./money-dto";

/** The parts of wealth.getDashboard the page reads (float major units today). */
export type DashboardInput = {
	totalNetWorth: number;
	totalLiquidAssets: number;
	history: { date: string; amount: number | null }[];
	assets: {
		id: string;
		name: string;
		type: AssetTypeKey;
		currency: string;
		balance: number;
		balanceInTargetCurrency: number;
		/** The stored balance, every digit. */
		storedBalance: string;
		version: number;
		/** Home currency per 1 unit of the account's currency, unrounded; null without a rate. */
		homePerUnit?: number | null;
		/** The stored rate (a Prisma Decimal); only a custom one is sent back. */
		exchangeRate: { toString(): string } | null;
		exchangeRateType: string | null;
		isLiquid: boolean;
		interestRate: number | null;
		minimumPayment?: { toString(): string } | null;
		dueDate?: number | null;
		rateMissing: boolean;
		updatedAt: Date;
		iconKind?: AccountIconKind | null;
		iconValue?: string | null;
	}[];
	closedAssets: {
		id: string;
		name: string;
		type: AssetTypeKey;
		currency: string;
		balance: number;
		closedAt: Date;
		iconKind?: AccountIconKind | null;
		iconValue?: string | null;
	}[];
};

export type WealthInput = {
	home: string;
	today: string;
	dashboard: DashboardInput;
	/** wealth.getRunwayStats: average monthly spending in the home currency. */
	averageMonthlySpend: number | null;
	rateTypes: Record<string, string[]>;
	/** Home per 1 unit of a currency at each rate type, unrounded text. */
	typeRates?: Record<string, Record<string, string>>;
	ratesUpdated: string | null;
	hideAmounts: boolean;
};

const GROUP_ORDER: GroupKey[] = [
	"cash",
	"investments",
	"crypto",
	"property",
	"liabilities",
];

const TYPE_INFO: Record<AssetTypeKey, { group: GroupKey; kind: AccountKind }> =
	{
		CASH: { group: "cash", kind: "cash" },
		INVESTMENT: { group: "investments", kind: "invest" },
		CRYPTO: { group: "crypto", kind: "crypto" },
		REAL_ESTATE: { group: "property", kind: "property" },
		VEHICLE: { group: "property", kind: "property" },
		LIABILITY_LOAN: { group: "liabilities", kind: "liability" },
		LIABILITY_CREDIT_CARD: { group: "liabilities", kind: "liability" },
		LIABILITY_MORTGAGE: { group: "liabilities", kind: "liability" },
	};

/** Days back to each range's first day; All starts at the first point. */
const DAYS: Record<Exclude<WealthRange, "All">, number> = {
	"1M": 30,
	"3M": 91,
	"6M": 182,
	"1Y": 365,
	"3Y": 1095,
};

const isoDay = (d: Date) => d.toISOString().slice(0, 10);

function daysBefore(iso: string, days: number): string {
	const d = new Date(`${iso}T00:00:00Z`);
	d.setUTCDate(d.getUTCDate() - days);
	return isoDay(d);
}

/**
 * One account as a row. A liability reads negative whatever sign it was
 * stored with (the e2e seed stores it negative, the forms positive).
 */
export function accountOf(
	a: DashboardInput["assets"][number],
	input: Pick<WealthInput, "home" | "rateTypes" | "typeRates">,
): WealthAccount {
	const info = TYPE_INFO[a.type];
	const liability = info.group === "liabilities";
	const signed = (m: Money) => (liability ? owing(m) : m);
	const foreign = a.currency !== input.home;
	// The home currency is never converted, so its rate types do not apply.
	const types = foreign ? (input.rateTypes[a.currency] ?? []) : [];
	return {
		id: a.id,
		name: a.name,
		type: a.type,
		kind: info.kind,
		group: info.group,
		amount: signed(moneyFromMajor(a.balance, a.currency)),
		storedSign: a.balance < 0 ? -1 : 1,
		stored: { version: a.version, balance: a.storedBalance },
		home: !foreign
			? undefined
			: a.rateMissing
				? null
				: signed(moneyFromMajor(a.balanceInTargetCurrency, input.home)),
		liquid: a.isLiquid && !liability,
		rateType: types.length > 1 ? a.exchangeRateType : null,
		rate: foreign && !a.rateMissing ? (a.homePerUnit ?? null) : null,
		rateTypes: types,
		typeRates: foreign ? (input.typeRates?.[a.currency] ?? {}) : {},
		valuation: {
			type: a.exchangeRateType,
			customRate:
				a.exchangeRateType === CUSTOM_RATE_TYPE && a.exchangeRate != null
					? a.exchangeRate.toString()
					: null,
		},
		apr: liability ? a.interestRate : null,
		terms: {
			minimum:
				a.minimumPayment == null
					? null
					: moneyFromMajor(Number(a.minimumPayment.toString()), a.currency),
			dueDay: a.dueDate ?? null,
		},
		updated: isoDay(a.updatedAt),
		closedOn: null,
		icon: iconOf(a),
	};
}

/** The home value that counts in totals: the amount itself at home, nothing without a rate. */
function counted(a: WealthAccount): Money | null {
	return a.home === undefined ? a.amount : a.home;
}

function groups(accounts: WealthAccount[], home: string): WealthGroup[] {
	return GROUP_ORDER.flatMap((key) => {
		const rows = accounts.filter((a) => a.group === key);
		if (!rows.length) return [];
		const values = rows.flatMap((a) => counted(a) ?? []);
		return [{ key, total: sumMoney(values, home), accounts: rows }];
	});
}

/**
 * The series slot of each asset group: ranked by total, largest first, with
 * a group at or below zero after every positive one. One owner: the group
 * list's dot and API v1's groups[].series both read it, so an overdrawn
 * group keeps a color. Liabilities have no slot (a hollow ring).
 */
function withSeries(list: WealthGroup[]): WealthGroup[] {
	const ranked = list
		.filter((g) => g.key !== "liabilities")
		.sort((x, y) => y.total.minor - x.total.minor);
	return list.map((g) => {
		const slot = ranked.indexOf(g) + 1;
		return slot > 0 ? { ...g, series: slot } : g;
	});
}

/**
 * Totals per key over the counted assets (liabilities left out), largest
 * first. A slice is a key whose total is above zero: one at or below zero
 * is not shown, and the whole is the sum of the slices, so the shares add
 * up to 100%. `slotOf` gives a key its series slot (groups only).
 */
function shares(
	assets: WealthAccount[],
	keyOf: (a: WealthAccount) => string,
	home: string,
	slotOf?: (key: string) => number | undefined,
): WealthShare[] {
	const byKey = new Map<string, Money[]>();
	for (const a of assets) {
		const v = counted(a);
		if (v) byKey.set(keyOf(a), [...(byKey.get(keyOf(a)) ?? []), v]);
	}
	const slices = [...byKey.entries()]
		.map(([key, list]) => ({ key, value: sumMoney(list, home) }))
		.filter((s) => s.value.minor > 0)
		.sort((x, y) => y.value.minor - x.value.minor);
	const whole = sumMoney(
		slices.map((s) => s.value),
		home,
	);
	return slices.map((s) => {
		const series = slotOf?.(s.key);
		return {
			...s,
			share: shareOf(s.value, whole),
			...(series ? { series } : {}),
		};
	});
}

/**
 * One point a day, ending today, so the chart's spacing is time and not the
 * number of updates: each is the last snapshot on or before its day
 * (balances hold until the next update), and a day before the first
 * snapshot is a gap, never zero. It starts at the longer of 3Y and the
 * first snapshot, so every range is a part of it.
 */
function series(
	history: DashboardInput["history"],
	today: string,
	home: string,
): WealthPoint[] {
	// A day with an account the rates cannot value is a gap, not a lower line.
	const points = [...history]
		.filter((h) => h.date <= today)
		.sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : 0))
		.map((h) => ({
			date: h.date,
			value: h.amount === null ? null : moneyFromMajor(h.amount, home),
		}));
	const first = points[0]?.date ?? today;
	const threeYears = daysBefore(today, DAYS["3Y"]);
	const start = first < threeYears ? first : threeYears;
	const out: WealthPoint[] = [];
	let next = 0;
	let held: WealthPoint["value"] = null;
	for (let day = start; day <= today; day = daysBefore(day, -1)) {
		while (next < points.length && (points[next]?.date ?? "") <= day) {
			held = points[next]?.value ?? null;
			next++;
		}
		out.push({ date: day, value: held });
	}
	return out;
}

/** The change as a basis: hundredths of a percent of |before|, half away from zero. */
function basisOf(amount: Money, before: Money): number | null {
	if (before.minor === 0) return null;
	const ratio =
		(BigInt(amount.minor) * 20000n) / BigInt(Math.abs(before.minor));
	return Number(ratio >= 0n ? (ratio + 1n) / 2n : (ratio - 1n) / 2n);
}

/**
 * Each range's first day and the change over it: net worth today against
 * the range's first day, or its first day with a value when the history is
 * younger than the range (`since` says which). Null when nothing in the
 * range has a value before today.
 */
function ranges(
	points: WealthPoint[],
	netWorth: Money,
	today: string,
): Record<WealthRange, WealthRangeView> {
	const firstValued = points.find((p) => p.value !== null)?.date ?? today;
	const out = {} as Record<WealthRange, WealthRangeView>;
	for (const range of RANGES) {
		const from = range === "All" ? firstValued : daysBefore(today, DAYS[range]);
		const base = points.find(
			(p) => p.date >= from && p.date < today && p.value !== null,
		);
		let change: WealthChange | null = null;
		if (base?.value) {
			const amount = subtractMoney(netWorth, base.value);
			change = { amount, basis: basisOf(amount, base.value), since: base.date };
		}
		out[range] = { from, change };
	}
	return out;
}

/** API v1's 30-day change: the 1M change, only when there is history that old. */
function change30(month: WealthRangeView): WealthView["change30"] {
	const c = month.change;
	if (!c || c.since !== month.from) return null;
	return { amount: c.amount, basis: c.basis };
}

function runway(liquid: Money, monthly: number | null, home: string) {
	if (!monthly || monthly <= 0 || liquid.minor <= 0) return null;
	const perMonth = moneyFromMajor(monthly, home);
	if (perMonth.minor <= 0) return null;
	// A count of months, one decimal: not money, so plain division is fine.
	const months = Math.round((liquid.minor / perMonth.minor) * 10) / 10;
	return { months, monthly: perMonth };
}

/** Builds the page's view from today's procedures, all money as Money DTOs. */
export function buildWealthView(input: WealthInput): WealthView {
	const { home, dashboard: d } = input;
	const open = d.assets.map((a) => accountOf(a, input));
	const assets = open.filter((a) => a.group !== "liabilities");
	const netWorth = moneyFromMajor(d.totalNetWorth, home);
	const liquid = moneyFromMajor(d.totalLiquidAssets, home);
	const grouped = withSeries(groups(open, home));
	const slots = new Map(grouped.map((g) => [g.key as string, g.series]));
	const byType = shares(
		assets,
		(a) => a.group,
		home,
		(key) => slots.get(key),
	);
	const points = series(d.history, input.today, home);
	const byRange = ranges(points, netWorth, input.today);
	return {
		home,
		today: input.today,
		netWorth,
		change30: change30(byRange["1M"]),
		series: points,
		ranges: byRange,
		groups: grouped,
		closed: d.closedAssets.map((c) => {
			const info = TYPE_INFO[c.type];
			const amount = moneyFromMajor(c.balance, c.currency);
			return {
				id: c.id,
				name: c.name,
				type: c.type,
				kind: info.kind,
				group: info.group,
				amount: info.group === "liabilities" ? owing(amount) : amount,
				storedSign: c.balance < 0 ? -1 : 1,
				stored: null,
				liquid: false,
				rateType: null,
				rate: null,
				rateTypes: input.rateTypes[c.currency] ?? [],
				typeRates: {},
				valuation: { type: null, customRate: null },
				apr: null,
				terms: { minimum: null, dueDay: null },
				updated: isoDay(c.closedAt),
				closedOn: isoDay(c.closedAt),
				icon: iconOf(c),
			};
		}),
		liquid,
		runway: runway(liquid, input.averageMonthlySpend, home),
		allocation: byType,
		breakdown: {
			byType,
			byCurrency: shares(assets, (a) => a.amount.currency, home),
			byLiquidity: shares(
				assets,
				(a) => (a.liquid ? "liquid" : "illiquid"),
				home,
			),
		},
		missingRates: open.filter((a) => a.home === null).length,
		ratesUpdated: input.ratesUpdated,
		hideAmounts: input.hideAmounts,
		rateTypes: input.rateTypes,
	};
}
