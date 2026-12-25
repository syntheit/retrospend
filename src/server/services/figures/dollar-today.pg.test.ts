/**
 * Dollar today on a real Postgres. PLN is this file's currency (no other pg
 * file prices it): official 10.20 and blue 10.80, both dated before any run
 * date, so the number does not move with the clock.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFigures } from "~/server/figures/read";
import { adminDb, createTestUser } from "~/test/pg-harness";
import { glance } from "./glance";

const NOW = new Date("2026-10-24T15:00:00Z");

async function user(home: string, defaults: object = {}) {
	const { user } = await createTestUser();
	await adminDb.user.update({
		where: { id: user.id },
		data: { homeCurrency: home, defaultRateTypes: defaults },
	});
	return user.id;
}

beforeAll(async () => {
	for (const [date, type, rate] of [
		["2026-10-01T00:00:00.000Z", "official", "10.20"],
		["2026-10-20T00:00:00.000Z", "blue", "10.80"],
	] as const) {
		const day = new Date(date);
		await adminDb.exchangeRate.upsert({
			where: { date_currency_type: { date: day, currency: "PLN", type } },
			create: { date: day, currency: "PLN", type, rate },
			update: {},
		});
	}
});

describe("figure rate.dollarToday", () => {
	it("the price of USD 1 in the home currency at the table's first choice (blue): PLN 10.80", async () => {
		const id = await user("PLN");
		const r = await readFigures(id, ["rate.dollarToday"]);
		expect(r.get("rate.dollarToday")).toEqual([
			{ minor: 1_080, currency: "PLN" },
		]);
	});

	it("the rate type the person chose for that home currency wins", async () => {
		const id = await user("PLN", { PLN: "official" });
		const r = await readFigures(id, ["rate.dollarToday"]);
		expect(r.get("rate.dollarToday")).toEqual([
			{ minor: 1_020, currency: "PLN" },
		]);
	});

	it("a home currency with no rates reads unavailable, never 1", async () => {
		const id = await user("ISK");
		const r = await readFigures(id, ["rate.dollarToday"]);
		expect(r.get("rate.dollarToday")).toBeNull();
	});

	it("a USD home has no such row", async () => {
		const id = await user("USD");
		expect(
			(await readFigures(id, ["rate.dollarToday"])).get("rate.dollarToday"),
		).toBeNull();
	});
});

describe("glance dollarToday", () => {
	it("carries the figure, the rate type used and the day the rate is from", async () => {
		const id = await user("PLN");
		const g = await glance(adminDb, id, {
			now: NOW,
			timeZone: "UTC",
		});
		expect(g.dollarToday).toEqual({
			id: "rate.dollarToday",
			value: { minor: 1_080, currency: "PLN" },
			rate: "10.8",
			rateType: "blue",
			rateDate: "2026-10-20",
			home: "PLN",
			others: [],
		});
	});

	describe("a stored rate with more decimals than the peso has", () => {
		// An instant no other file stores ARS at, and the newest one at NOW.
		const date = new Date("2026-10-24T14:59:00Z");
		afterAll(() =>
			adminDb.exchangeRate.deleteMany({ where: { currency: "ARS", date } }),
		);

		it("rounds the main rate and the others half to even", async () => {
			await adminDb.exchangeRate.createMany({
				data: [
					{ type: "blue", rate: "1743.665" },
					{ type: "crypto", rate: "1743.665" },
					{ type: "official", rate: "1743.675" },
				].map((r) => ({ ...r, currency: "ARS", date })),
			});
			const g = await glance(adminDb, await user("ARS"), {
				now: NOW,
				timeZone: "UTC",
			});
			// 1,743.665 is halfway between 1,743.66 and 1,743.67, and 1,743.675
			// between 1,743.67 and 1,743.68: the even centavo of each is taken.
			const ars = (minor: number) => ({ minor, currency: "ARS" });
			expect(g.dollarToday).toEqual({
				id: "rate.dollarToday",
				value: ars(174_366),
				rate: "1743.665",
				rateType: "blue",
				rateDate: "2026-10-24",
				home: "ARS",
				others: [
					{ rateType: "crypto", value: ars(174_366) },
					{ rateType: "official", value: ars(174_368) },
				],
			});
		});
	});

	it("no rate at all: the row stays with no value, the type unknown", async () => {
		const id = await user("ISK");
		const g = await glance(adminDb, id, {
			now: NOW,
			timeZone: "UTC",
		});
		expect(g.dollarToday).toEqual({
			id: "rate.dollarToday",
			value: null,
			rate: null,
			rateType: null,
			rateDate: null,
			home: "ISK",
			others: [],
		});
	});

	it("USD and crypto homes leave the row out", async () => {
		for (const home of ["USD", "BTC"]) {
			const g = await glance(adminDb, await user(home), {
				now: NOW,
				timeZone: "UTC",
			});
			expect(g.dollarToday, home).toBeNull();
		}
	});
});
