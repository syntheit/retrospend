import { describe, expect, it } from "vitest";
import {
	resolveSplits,
	SplitComputationError,
	type SplitParticipantInput,
} from "./shared-split-computation";

const payer = { participantType: "user" as const, participantId: "alice" };

function user(id: string): SplitParticipantInput {
	return { participantType: "user", participantId: id };
}

function sumCents(splits: Array<{ shareAmount: number }>): number {
	return Math.round(splits.reduce((a, s) => a + s.shareAmount, 0) * 100);
}

describe("resolveSplits", () => {
	describe("EQUAL", () => {
		it("divides evenly when the amount is divisible", () => {
			const splits = resolveSplits({
				mode: "EQUAL",
				currency: "USD",
				amount: 100,
				participants: [user("alice"), user("bob")],
				paidBy: payer,
			});
			expect(splits.map((s) => s.shareAmount)).toEqual([50, 50]);
		});

		it("gives the leftover cent to the payer first", () => {
			const splits = resolveSplits({
				mode: "EQUAL",
				currency: "USD",
				amount: 100,
				participants: [user("alice"), user("bob"), user("carol")],
				paidBy: payer,
			});
			// alice (payer) gets the extra cent
			expect(splits.map((s) => s.shareAmount)).toEqual([33.34, 33.33, 33.33]);
			expect(sumCents(splits)).toBe(10000);
		});

		it("payer outside the split: fills remaining rows from index 0", () => {
			const splits = resolveSplits({
				mode: "EQUAL",
				currency: "USD",
				amount: 100,
				participants: [user("bob"), user("carol"), user("dave")],
				paidBy: payer, // alice, not in the split
			});
			expect(splits.map((s) => s.shareAmount)).toEqual([33.34, 33.33, 33.33]);
			expect(sumCents(splits)).toBe(10000);
		});

		it("single participant owes the whole amount", () => {
			const splits = resolveSplits({
				mode: "EQUAL",
				currency: "USD",
				amount: 42.5,
				participants: [user("bob")],
				paidBy: payer,
			});
			expect(splits).toHaveLength(1);
			expect(splits[0]!.shareAmount).toBe(42.5);
		});

		it("$0.01 across 2, payer gets the only cent", () => {
			const splits = resolveSplits({
				mode: "EQUAL",
				currency: "USD",
				amount: 0.01,
				participants: [user("alice"), user("bob")],
				paidBy: payer,
			});
			expect(splits.map((s) => s.shareAmount)).toEqual([0.01, 0]);
		});

		it("preserves guest and shadow participant types", () => {
			const splits = resolveSplits({
				mode: "EQUAL",
				currency: "USD",
				amount: 10,
				participants: [
					user("alice"),
					{ participantType: "guest", participantId: "g1" },
					{ participantType: "shadow", participantId: "s1" },
				],
				paidBy: payer,
			});
			expect(splits.find((s) => s.participantId === "g1")!.participantType).toBe(
				"guest",
			);
			expect(splits.find((s) => s.participantId === "s1")!.participantType).toBe(
				"shadow",
			);
			expect(splits.find((s) => s.participantId === "alice")!.shareAmount).toBe(
				3.34,
			);
		});
	});

	describe("EXACT", () => {
		it("passes through exact amounts that sum to the total", () => {
			const splits = resolveSplits({
				mode: "EXACT",
				currency: "USD",
				amount: 100,
				participants: [
					{ ...user("alice"), shareAmount: 70 },
					{ ...user("bob"), shareAmount: 30 },
				],
				paidBy: payer,
			});
			expect(splits.map((s) => s.shareAmount)).toEqual([70, 30]);
		});

		it("throws when the amounts do not sum to the total", () => {
			expect(() =>
				resolveSplits({
					mode: "EXACT",
					currency: "USD",
					amount: 100,
					participants: [
						{ ...user("alice"), shareAmount: 60 },
						{ ...user("bob"), shareAmount: 50 },
					],
					paidBy: payer,
				}),
			).toThrow(SplitComputationError);
		});

		it("throws with the transaction-amount message", () => {
			expect(() =>
				resolveSplits({
					mode: "EXACT",
					currency: "USD",
					amount: 100,
					participants: [{ ...user("alice"), shareAmount: 90 }],
					paidBy: payer,
				}),
			).toThrow("Split amounts must sum to the transaction amount");
		});
	});

	describe("PERCENTAGE", () => {
		it("computes amounts from percentages and keeps sharePercentage", () => {
			const splits = resolveSplits({
				mode: "PERCENTAGE",
				currency: "USD",
				amount: 100,
				participants: [
					{ ...user("alice"), sharePercentage: 60 },
					{ ...user("bob"), sharePercentage: 40 },
				],
				paidBy: payer,
			});
			expect(splits[0]!.shareAmount).toBe(60);
			expect(splits[1]!.shareAmount).toBe(40);
			expect(splits[0]!.sharePercentage).toBe(60);
		});

		it("routes the rounding remainder to the payer", () => {
			const splits = resolveSplits({
				mode: "PERCENTAGE",
				currency: "USD",
				amount: 33.33,
				participants: [
					{ ...user("alice"), sharePercentage: 50 },
					{ ...user("bob"), sharePercentage: 50 },
				],
				paidBy: payer,
			});
			expect(splits[0]!.shareAmount).toBe(16.67); // payer
			expect(splits[1]!.shareAmount).toBe(16.66);
			expect(sumCents(splits)).toBe(3333);
		});

		it("payer outside the split: remainder goes to the last row", () => {
			const splits = resolveSplits({
				mode: "PERCENTAGE",
				currency: "USD",
				amount: 33.33,
				participants: [
					{ ...user("bob"), sharePercentage: 50 },
					{ ...user("carol"), sharePercentage: 50 },
				],
				paidBy: payer, // alice, outside
			});
			expect(splits[0]!.shareAmount).toBe(16.66);
			expect(splits[1]!.shareAmount).toBe(16.67); // last row absorbs remainder
			expect(sumCents(splits)).toBe(3333);
		});

		it("throws when percentages do not sum to 100", () => {
			expect(() =>
				resolveSplits({
					mode: "PERCENTAGE",
					currency: "USD",
					amount: 100,
					participants: [
						{ ...user("alice"), sharePercentage: 50 },
						{ ...user("bob"), sharePercentage: 40 },
					],
					paidBy: payer,
				}),
			).toThrow("Percentages must sum to 100");
		});

		it("throws when sharePercentage is missing", () => {
			expect(() =>
				resolveSplits({
					mode: "PERCENTAGE",
					currency: "USD",
					amount: 100,
					participants: [user("alice"), { ...user("bob"), sharePercentage: 50 }],
					paidBy: payer,
				}),
			).toThrow("missing sharePercentage");
		});
	});

	describe("SHARES", () => {
		it("splits by weight and keeps shareUnits", () => {
			const splits = resolveSplits({
				mode: "SHARES",
				currency: "USD",
				amount: 90,
				participants: [
					{ ...user("alice"), shareUnits: 2 },
					{ ...user("bob"), shareUnits: 1 },
				],
				paidBy: payer,
			});
			expect(splits[0]!.shareAmount).toBe(60);
			expect(splits[1]!.shareAmount).toBe(30);
			expect(splits[0]!.shareUnits).toBe(2);
		});

		it("routes the remainder to the payer when in the split", () => {
			const splits = resolveSplits({
				mode: "SHARES",
				currency: "USD",
				amount: 100,
				participants: [
					{ ...user("alice"), shareUnits: 10 },
					{ ...user("bob"), shareUnits: 1 },
				],
				paidBy: payer,
			});
			// alice floor 9090 + remainder cent = 9091
			expect(splits[0]!.shareAmount).toBe(90.91);
			expect(splits[1]!.shareAmount).toBe(9.09);
			expect(sumCents(splits)).toBe(10000);
		});

		it("payer outside the split: remainder goes to the last row", () => {
			const splits = resolveSplits({
				mode: "SHARES",
				currency: "USD",
				amount: 100,
				participants: [
					{ ...user("bob"), shareUnits: 10 },
					{ ...user("carol"), shareUnits: 1 },
				],
				paidBy: payer, // alice, outside
			});
			expect(splits[0]!.shareAmount).toBe(90.9);
			expect(splits[1]!.shareAmount).toBe(9.1); // last row absorbs remainder
			expect(sumCents(splits)).toBe(10000);
		});

		it("throws when shareUnits is missing", () => {
			expect(() =>
				resolveSplits({
					mode: "SHARES",
					currency: "USD",
					amount: 100,
					participants: [user("alice"), { ...user("bob"), shareUnits: 1 }],
					paidBy: payer,
				}),
			).toThrow("shareUnits >= 1");
		});

		it.each([0, -1, 1.5])("throws for %s units, though the rest add up", (units) => {
			expect(() =>
				resolveSplits({
					mode: "SHARES",
					currency: "ARS",
					amount: 100,
					participants: [
						{ ...user("alice"), shareUnits: 3 },
						{ ...user("bob"), shareUnits: units },
					],
					paidBy: payer,
				}),
			).toThrow("Participant bob must have shareUnits >= 1");
		});
	});
});

// Ties and the remainder rule on the number edge: a typed amount is read
// through fromFloat (float noise trimmed) and rounded half to even, then the
// BigInt cent math takes over untouched.
describe("resolveSplits at the number edge", () => {
	const carol = { participantType: "user" as const, participantId: "carol" };

	it("a three-way split of 100.00 leaves the cent with the payer's row", () => {
		// 10000 cents / 3 = 3333 r 1. Carol paid, so her row takes the cent:
		// 33.33 + 33.33 + 33.34.
		const splits = resolveSplits({
			mode: "EQUAL",
			currency: "USD",
			amount: 100,
			participants: [user("alice"), user("bob"), user("carol")],
			paidBy: carol,
		});
		expect(splits.map((s) => s.shareAmount)).toEqual([33.33, 33.33, 33.34]);
	});

	it("a typed 0.285 is 28.5 cents, half even gives 28, so two ways is 0.14 each", () => {
		const splits = resolveSplits({
			mode: "EQUAL",
			currency: "USD",
			amount: 0.285,
			participants: [user("alice"), user("bob")],
			paidBy: payer,
		});
		expect(splits.map((s) => s.shareAmount)).toEqual([0.14, 0.14]);
	});

	it("a typed 0.295 is 29.5 cents, half even gives 30, so two ways is 0.15 each", () => {
		const splits = resolveSplits({
			mode: "EQUAL",
			currency: "USD",
			amount: 0.295,
			participants: [user("alice"), user("bob")],
			paidBy: payer,
		});
		expect(splits.map((s) => s.shareAmount)).toEqual([0.15, 0.15]);
	});

	it("a JPY tie rounds to the even yen: 1257.5 is 1258, 1252.5 is 1252", () => {
		const split = (amount: number) =>
			resolveSplits({
				mode: "EQUAL",
				currency: "JPY",
				amount,
				participants: [user("alice"), user("bob")],
				paidBy: payer,
			}).map((s) => s.shareAmount);
		// 1258 / 2 = 629 each; 1252 / 2 = 626 each.
		expect(split(1257.5)).toEqual([629, 629]);
		expect(split(1252.5)).toEqual([626, 626]);
	});

	it("float noise is not a tie: 1.1 + 2.2 (3.3000000000000003) splits as 3.30", () => {
		// 330 cents / 2 = 165 each.
		const splits = resolveSplits({
			mode: "EQUAL",
			currency: "USD",
			amount: 1.1 + 2.2,
			participants: [user("alice"), user("bob")],
			paidBy: payer,
		});
		expect(splits.map((s) => s.shareAmount)).toEqual([1.65, 1.65]);
	});

	it("a percentage split of an ARS tie keeps the totals whole: 0.285 at 50/50 is 14 + 14", () => {
		const splits = resolveSplits({
			mode: "PERCENTAGE",
			currency: "ARS",
			amount: 0.285,
			participants: [
				{ ...user("alice"), sharePercentage: 50 },
				{ ...user("bob"), sharePercentage: 50 },
			],
			paidBy: payer,
		});
		expect(splits.map((s) => s.shareAmount)).toEqual([0.14, 0.14]);
	});
});
