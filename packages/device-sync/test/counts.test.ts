/** What a phone knows after a head, and what the next head says: the cases a whole vault seldom reaches. */
import { describe, expect, it } from "vitest";
import {
	countsAfter,
	countsIn,
	inReceipt,
	isKnownTo,
	isNews,
	MOST_WRITERS,
} from "../src/counts";
import type { Payload } from "../src/records";

/** A head with these writers, each with one upload at a version of its own. */
const head = (...writers: string[]): Payload => ({
	counts: Object.fromEntries(writers.map((name, n) => [name, [1, n + 1]])),
});
const many = (count: number, first = 0) =>
	Array.from(
		{ length: count },
		(_, n) => `w${String(n + first).padStart(2, "0")}`,
	);

describe("what a receipt has room for", () => {
	it("is all that is known, up to 32 names, those in the head first", () => {
		const few = { a: 1, b: 2 };
		expect(inReceipt(few, head("a"))).toEqual(few);
		expect(inReceipt(few, null)).toEqual(few);
		// "a..." would come first by its name.
		const known = Object.fromEntries(
			[...many(MOST_WRITERS), "a1", "a2"].map((name) => [name, 3]),
		);
		const told = inReceipt(known, head(...many(MOST_WRITERS)));
		expect(Object.keys(told).sort()).toEqual(many(MOST_WRITERS));
		const last = inReceipt(known, head("a2", ...many(MOST_WRITERS - 1)));
		expect(last).toHaveProperty("a2");
		expect(last).not.toHaveProperty("a1");
		expect(last).not.toHaveProperty(`w${MOST_WRITERS - 1}`);
		expect(isKnownTo(known, last)).toBe(false);
	});
});

describe("the next head", () => {
	it("lets the one that wrote longest ago go, and never the one that writes", () => {
		const own = { writer: "aa", count: 1, at: 40 };
		const counts = countsAfter(head(...many(MOST_WRITERS)), {}, own);
		expect(Object.keys(counts)).toHaveLength(MOST_WRITERS);
		expect(counts).not.toHaveProperty("w00");
		expect(counts.aa).toEqual([1, 40]);
	});
	it("passes on what there is room for, and pushes nobody out for it", () => {
		const own = { writer: "aa", count: 1, at: 40 };
		const known = Object.fromEntries(many(MOST_WRITERS + 4).map((w) => [w, 2]));
		const crowded = countsAfter(null, known, own);
		expect(Object.keys(crowded)).toHaveLength(MOST_WRITERS);
		expect(crowded.aa).toEqual([1, 40]);
		// In a full head the ones it has are raised, and no name is new.
		const full = head(...many(MOST_WRITERS - 1), "aa");
		const next = countsAfter(full, { ...known, new: 9 }, own);
		expect(Object.keys(next).sort()).toEqual(
			["aa", ...many(MOST_WRITERS - 1)].sort(),
		);
		expect(next.w00).toEqual([2, 1]);
		// One place left is the writer's own, and nobody goes for the others.
		const almost = head(...many(MOST_WRITERS - 1));
		expect(Object.keys(countsAfter(almost, { new: 9 }, own)).sort()).toEqual(
			["aa", ...many(MOST_WRITERS - 1)].sort(),
		);
	});
	it("never lowers a count, and reads only counts", () => {
		const own = { writer: "me", count: 3, at: 9 };
		const last: Payload = { counts: { a: [5, 2], b: "x", c: [1] } };
		expect(countsAfter(last, { a: 4, d: 7 }, own)).toEqual({
			a: [5, 2],
			d: [7, 9],
			me: [3, 9],
		});
		expect(countsIn({ counts: null })).toEqual({});
	});
	it("is only written for what it does not count yet, and never when it is full: it would be written again and again", () => {
		expect(isNews({ w00: 1 }, head("w00"))).toBe(false);
		expect(isNews({ w00: 2 }, head("w00"))).toBe(true);
		expect(isNews({ old: 1 }, head("w00"))).toBe(true);
		expect(isNews({ old: 1 }, head(...many(MOST_WRITERS)))).toBe(false);
	});
	it("one more upload of anybody is not known", () => {
		expect(isKnownTo({ a: 1 }, { a: 1, b: 2 })).toBe(true);
		expect(isKnownTo({ a: 2 }, { a: 1, b: 2 })).toBe(false);
		expect(isKnownTo({ c: 1 }, { a: 1 })).toBe(false);
	});
});
