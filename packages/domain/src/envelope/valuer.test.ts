/**
 * The frozen key's row id and the source of each fresh value (valuer.ts). The
 * source says whose row a value was made for, so only the caller's own are
 * sealed; the parser is the one reading of the key's first segment, which the
 * server's own-row SQL filter is held to (sync/budget-block.frozen-owner.pg.test.ts).
 */
import { describe, expect, it } from "vitest";
import {
	activityEntries,
	type ExpenseRow,
	frozenKey,
	moneyInEntries,
	rowIdOfFrozenKey,
	type ShareRow,
} from "./entries";
import { splitEvents } from "./split-events";
import { dec } from "./units";
import { type FrozenSource, Valuer } from "./valuer";

const periods = [{ fromMonth: 202611, startDay: 1 }];
const valuer = () =>
	new Valuer(
		{
			bookCurrency: "ARS",
			periods: [{ fromMonth: 202611, startDay: 1, rateType: "blue" }],
			defaultRateType: "blue",
			usdRate: (currency) => (currency === "ARS" ? "1500" : null),
		},
		"UTC",
		periods,
	);

const usd = (id: string): ExpenseRow => ({
	id,
	amount: dec("10"),
	currency: "USD",
	amountInUSD: dec("10"),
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
			const key = frozenKey(usd(id), "2026-11-06", "blue");
			expect(rowIdOfFrozenKey(key)).toBe(id);
		}
	});

	it("reads up to the first bar, so an id with a bar in it reads short, as the SQL does", () => {
		const key = frozenKey(usd("a|b"), "2026-11-06", "blue");
		expect(rowIdOfFrozenKey(key)).toBe("a");
		expect(rowIdOfFrozenKey("")).toBe("");
		expect(rowIdOfFrozenKey("plain")).toBe("plain");
		expect(rowIdOfFrozenKey("|x")).toBe("");
	});
});

describe("the source of a fresh value", () => {
	it("is whatever the caller says, per call", () => {
		const v = valuer();
		const sources: FrozenSource[] = ["own", "share", "splitEvent"];
		for (const source of sources) {
			v.value(usd(`row-${source}`), "2026-11-06", 202611, source);
		}
		expect(v.fresh.map((f) => [rowIdOfFrozenKey(f.key), f.source])).toEqual([
			["row-own", "own"],
			["row-share", "share"],
			["row-splitEvent", "splitEvent"],
		]);
	});

	it("is own for spending, refunds and money in, share for a share, splitEvent for a split event", () => {
		const v = valuer();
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
				spending: [usd("spent")],
				refunds: [usd("refunded")],
				shares: [share],
				shareRate: () => "1",
			},
			v,
			{ categoryOf: () => null, envelopeOf: () => null },
		);
		moneyInEntries([{ ...usd("income"), direction: "IN" }], v);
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
