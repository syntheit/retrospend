/** What a phone knows after a head, and what the next head says: the cases a whole vault seldom reaches. */
import { describe, expect, it } from "vitest";
import {
	countsAfter,
	countsIn,
	isKnownTo,
	isNews,
	learned,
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

describe("a writer the next head no longer has", () => {
	const known = { old: 4, w01: 1 };
	const before = head("old", ...many(MOST_WRITERS - 1));
	const full = head(...many(MOST_WRITERS));

	it("made room in a full one that follows, and is known to be in there", () => {
		expect(learned(known, before, full, { next: true })).not.toHaveProperty(
			"old",
		);
	});
	it("is still known when the head is not full: it was written anew", () => {
		const anew = head("w01");
		expect(learned(known, before, anew, { next: true }).old).toBe(4);
	});
	it("is still known when the server went back", () => {
		expect(learned(known, before, full, { next: false }).old).toBe(4);
	});
	it("is still known when the head before did not have it either: it is of before a restore", () => {
		const without = head(...many(MOST_WRITERS - 1));
		expect(learned(known, without, full, { next: true }).old).toBe(4);
	});
});

describe("the next head", () => {
	it("lets the one that wrote longest ago go, and never the one that writes", () => {
		const own = { writer: "aa", count: 1, at: 40 };
		const counts = countsAfter(head(...many(MOST_WRITERS)), {}, own);
		expect(Object.keys(counts)).toHaveLength(MOST_WRITERS);
		expect(counts).not.toHaveProperty("w00");
		expect(counts.aa).toEqual([1, 40]);
		// Passed on all at once, they are as new as its own.
		const known = Object.fromEntries(many(MOST_WRITERS + 4).map((w) => [w, 2]));
		const crowded = countsAfter(null, known, own);
		expect(Object.keys(crowded)).toHaveLength(MOST_WRITERS);
		expect(crowded.aa).toEqual([1, 40]);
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
