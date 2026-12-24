/** A few rows of one person whose home currency is ARS and whose day is Tokyo's, in the inventory's wire form. */
import type { FullRow } from "../src/types";
import { wholeRow } from "./whole-row";

export const USER = "cuser0000000000000000000a";
export const ZONE = "Asia/Tokyo";
/** 00:00 on the 16th in Tokyo, the 15th everywhere west of it. */
export const NOW = "2026-10-15T15:00:00.000Z";

export const ledger = (): FullRow[] => [
	wholeRow("User", {
		id: USER,
		name: "Ana",
		username: "ana",
		email: "ana@example.test",
		homeCurrency: "ARS",
		timeZone: ZONE,
	}),
	wholeRow("ExchangeRate", {
		id: "crate0000000000000000000a",
		currency: "ARS",
		type: "blue",
		rate: "1500",
		date: "2026-10-01T00:00:00.000Z",
	}),
	wholeRow("Category", {
		id: "ccat00000000000000000000a",
		name: "Food",
		color: "emerald",
		kind: "EXPENSE",
		version: 1,
		userId: USER,
	}),
];
