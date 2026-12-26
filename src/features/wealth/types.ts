/**
 * What the Wealth page renders, as the server builds it (server/view-model.ts).
 * Every amount is a Money DTO in minor units and every share is in
 * hundredths of a percent: the client formats, it never computes (R9).
 */
import type { MoneyValue } from "~/components/money/format";
import type { AccountKind, Basis } from "~/components/rows/types";
import type { AccountIcon } from "~/lib/account-icons";

export type AssetTypeKey =
	| "CASH"
	| "INVESTMENT"
	| "CRYPTO"
	| "REAL_ESTATE"
	| "VEHICLE"
	| "LIABILITY_LOAN"
	| "LIABILITY_CREDIT_CARD"
	| "LIABILITY_MORTGAGE";

export type GroupKey =
	| "cash"
	| "investments"
	| "crypto"
	| "property"
	| "liabilities";

export type WealthAccount = {
	id: string;
	name: string;
	type: AssetTypeKey;
	kind: AccountKind;
	group: GroupKey;
	/** Native amount; liabilities are negative. */
	amount: MoneyValue;
	/** The sign the balance is stored with, so a write keeps it (liabilities only). */
	storedSign: 1 | -1;
	/** The account as it was read, every digit of its balance: what an edit is made on. Null once closed. */
	stored: { version: number; balance: string } | null;
	/** Home value: undefined in the home currency, null with no rate. */
	home?: MoneyValue | null;
	liquid: boolean;
	/** The rate type the account is valued at, when its currency has several. */
	rateType: string | null;
	/** Home per 1 unit of the account's currency, unrounded; null in home or without a rate. Show it with the formatter, always beside the type. */
	rate: number | null;
	/** Every rate type the server has for the account's currency. */
	rateTypes: string[];
	/** Home per 1 unit of the account's currency at each of those types, unrounded text. */
	typeRates: Record<string, string>;
	/**
	 * How the account is valued as stored: its rate type and, for a custom
	 * rate, the rate as typed (exact decimal text). Sent back on save, so an
	 * edit that leaves the rate alone never revalues the account.
	 */
	valuation: { type: string | null; customRate: string | null };
	/** Interest rate of a liability, as typed (118 is 118%). */
	apr: number | null;
	/** What a debt asks each month, as a new account may state it. */
	terms: { minimum: MoneyValue | null; dueDay: number | null };
	/** ISO date of the last change. */
	updated: string;
	/** ISO date it was closed; null while open. */
	closedOn: string | null;
	/** The mark beside it; null keeps the glyph of its type. */
	icon: AccountIcon | null;
};

export type WealthGroup = {
	key: GroupKey;
	/** Sum of the group's home values; accounts without a rate are left out. */
	total: MoneyValue;
	accounts: WealthAccount[];
	/** Series slot of an asset group, largest total first, at or below zero last; none for liabilities. */
	series?: number;
};

/** One slice of a breakdown: a group key, a currency code or "liquid"/"illiquid". */
export type WealthShare = {
	key: string;
	value: MoneyValue;
	share: Basis;
	/** Series slot (groups only): the group's own, as in WealthGroup. */
	series?: number;
};

export const RANGES = ["1M", "3M", "6M", "1Y", "3Y", "All"] as const;
export type WealthRange = (typeof RANGES)[number];

/** A day's net worth; null before the first snapshot (a gap, never zero). */
export type WealthPoint = { date: string; value: MoneyValue | null };

/** Net worth today against a baseline day: the amount and its basis (null from zero). */
export type WealthChange = {
	amount: MoneyValue;
	basis: Basis | null;
	/** ISO date of the baseline: the range's first day, or its first day with a value. */
	since: string;
};

/** What a range shows: the series from `from` on, and the change over it. */
export type WealthRangeView = {
	/** ISO date of the range's first day. */
	from: string;
	/** Null with no value in the range before today. */
	change: WealthChange | null;
};

export type WealthView = {
	home: string;
	/** ISO date of today on the server. */
	today: string;
	netWorth: MoneyValue;
	/** The change over 30 days (API v1): the 1M change, null with no history that old. */
	change30: { amount: MoneyValue; basis: Basis | null } | null;
	/** One point a day, oldest first, ending today; each range is the part from its `from` on. */
	series: WealthPoint[];
	ranges: Record<WealthRange, WealthRangeView>;
	groups: WealthGroup[];
	closed: WealthAccount[];
	liquid: MoneyValue;
	/** Months the liquid assets last at the average monthly spending. */
	runway: { months: number; monthly: MoneyValue } | null;
	allocation: WealthShare[];
	breakdown: {
		byType: WealthShare[];
		byCurrency: WealthShare[];
		byLiquidity: WealthShare[];
	};
	/** Open accounts left out of net worth for want of a rate. */
	missingRates: number;
	/** ISO date of the newest rate on the server. */
	ratesUpdated: string | null;
	/** The user's "hide amounts" default. */
	hideAmounts: boolean;
	/** Rate types per currency, for the account sheets. */
	rateTypes: Record<string, string[]>;
};
