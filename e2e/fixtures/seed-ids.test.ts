import { netWorthChange } from "@retrospend/domain/accounts/net-worth-change";
import { dec } from "@retrospend/domain/precise-decimal";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ACCOUNTS, balanceHistory, SEED_RATES } from "./ledger";
import { PROJECT_IDS, seedId } from "./personas";

describe("seed ids", () => {
	it("pass the routers' cuid check", () => {
		const ids = [
			...Object.values(PROJECT_IDS),
			seedId("cat", "sofia", "Food Delivery"),
			seedId("rate", "ARS", "official"),
			seedId("asset", "cash_usd"),
			seedId("budget", "total", "0"),
			seedId("rec", "alquiler"),
		];
		for (const id of ids) expect(z.cuid().safeParse(id).success, id).toBe(true);
	});

	it("keep parts apart", () => {
		expect(seedId("asset", "visa")).toBe("ce2easset0visa");
	});
});

describe("seed accounts", () => {
	// WealthService subtracts liabilities, so a negative one would add twice.
	it("hold liabilities as positive balances", () => {
		const liabilities = ACCOUNTS.filter((a) => a.type.startsWith("LIABILITY_"));
		expect(liabilities.length).toBeGreaterThan(0);
		for (const a of liabilities) expect(a.balance).toBeGreaterThan(0);
	});

	// Every wobble a month back is 0.012, so an asset stood at 0.967 of what it
	// holds and the card at 1.047. What each grew since, in ARS:
	//   Galicia 60,720  Mercado Pago 20,196  FCI 138,600  card 22,842 less owed
	//   Wise USD 77.55 and cash USD 26.40, at 1,450: 112,447.50 and 38,280
	// All of it was typed as a balance, and no rate moved.
	it("changed in the last 30 days by what each grew, and nothing by rates", () => {
		const anchor = { year: 2026, month: 11, day: 26 };
		const now = new Date("2026-12-26T15:00:00Z");
		const histories = ACCOUNTS.map((a, index) => ({
			account: {
				id: a.key,
				type: a.type,
				currency: a.currency,
				exchangeRateType: null,
				exchangeRate: null,
				closedAt: null,
			},
			checkpoints: balanceHistory(a, index, anchor)
				.map(({ date, balance, recordedAt = now }) => ({
					date,
					recordedAt,
					balance: dec(balance.toFixed(2)),
					currency: a.currency,
					exchangeRateType: null,
				}))
				.reverse(),
			legs: [],
			rateTypes: [],
		}));
		const rate = SEED_RATES[0].rate;
		const change = netWorthChange(
			histories,
			[],
			{ from: "2026-11-26", to: "2026-12-26" },
			"ARS",
			(currency) => ({
				rate: currency === "USD" ? 1 : rate,
				type: "official",
				date: now,
				onOrBefore: true,
			}),
		);
		expect(change?.total).toBe(39_308_550);
		expect(change?.parts).toMatchObject({
			notLogged: 39_308_550,
			revaluation: 0,
		});
	});
});
