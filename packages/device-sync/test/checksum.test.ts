/** What the two sums of a head prove of the records a phone was given, and what the next head says (src/checksum.ts). */
import { setSumKey } from "@retrospend/crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { asGiven, createChecksum } from "../src/checksum";
import type { Held } from "../src/held";
import type { Payload } from "../src/records";
import type { Keys } from "../src/types";
import { p } from "./world";

const keys = {
	idKey: new Uint8Array(32).fill(1),
	sumKey: setSumKey(p, new Uint8Array(32).fill(2)),
} as Keys;
/** A name of a sealing. */
const n = (letter: string) => letter.repeat(32);
const row: Payload = { table: "Expense", row: { id: "x" } };
const good = (version: number, name: string): Held => ({
	v: version,
	s: version,
	seal: { name, seen: [] },
	own: null,
	p: row,
});
/** Nobody can open what the server has. `copy`: this phone's own, of this version and sealing. */
const hurt = (
	version: number,
	name: string,
	copy?: [version: number, name: string],
): Held => ({
	v: copy?.[0] ?? 0,
	s: version,
	seal: { name, seen: [] },
	own: copy ? { name: copy[1], seen: [] } : null,
	p: copy ? row : null,
	bad: "altered",
});
type All = Record<string, Held>;
const of = (all: All) => new Map(Object.entries(all));

let sums: ReturnType<typeof createChecksum>;
beforeEach(() => {
	sums = createChecksum(p, () => keys);
});
const headOf = (all: All): Payload => sums.anew(of(all), []);
const WHOLE = { a: good(1, n("A")), b: good(5, n("B")), c: good(2, n("C")) };
const says = (all: All, isServers = true, head = headOf(WHOLE)) => {
	const found = sums.proves({ payload: head, isServers }, of(all));
	return found && Object.fromEntries(found);
};

describe("whether the vault is whole", () => {
	it("by the records as given, also one nobody can open whose nonce is left, whatever its number", () => {
		expect(says(WHOLE)).toEqual({});
		expect(says({ ...WHOLE, b: hurt(5, n("B")) })).toEqual({ b: n("B") });
		expect(says({ ...WHOLE, b: hurt(77, n("B")) })).toEqual({ b: n("B") });
		// This phone has another history's under the same number: that is not asked first.
		const other = hurt(5, n("B"), [5, n("Y")]);
		expect(says({ ...WHOLE, b: other })).toEqual({ b: n("B") });
	});

	it("by this phone's own copy of the very version given, where the nonce is gone", () => {
		const b = hurt(5, n("X"), [5, n("B")]);
		for (const isServers of [true, false])
			expect(says({ ...WHOLE, b }, isServers)).toEqual({ b: n("B") });
		// Beside one that is exact in both, and one of an earlier sealing.
		const a = hurt(1, n("A"), [1, n("A")]);
		expect(says({ ...WHOLE, a, b })).toEqual({ a: n("A"), b: n("B") });
		expect(says({ ...WHOLE, b: hurt(5, n("X"), [5, n("Y")]) })).toBeNull();
	});

	it("by a copy of any version only under the very head the server has", () => {
		const b = hurt(6, n("X"), [5, n("B")]);
		expect(says({ ...WHOLE, b })).toEqual({ b: n("B") });
		// Under an older one the copy may be newer than what that head counted.
		expect(says({ ...WHOLE, b }, false)).toBeNull();
	});

	it("not without a record, with another sealing of a good one, or with one the head does not count", () => {
		const { c: _c, ...less } = WHOLE;
		expect(says(less)).toBeNull();
		expect(says({ ...WHOLE, c: good(2, n("D")) })).toBeNull();
		expect(says({ ...WHOLE, d: good(1, n("D")) })).toBeNull();
		// The copy of a good record is nobody's business.
		const swapped = { ...good(2, n("D")), own: { name: n("C"), seen: [] } };
		expect(says({ ...WHOLE, c: swapped })).toBeNull();
		// However much is damaged beside it.
		const damaged = { a: hurt(1, n("A")), b: hurt(5, n("B"), [5, n("B")]) };
		expect(says({ ...WHOLE, ...damaged, c: good(2, n("D")) })).toBeNull();
	});

	it("a record without a nonce counts as one, and one the server does not have as none", () => {
		const none = { ...WHOLE, d: hurt(1, "") };
		expect(says(none)).toBeNull();
		expect(says(none, true, headOf(none))).toEqual({ d: "" });
		const gone: Held = { ...good(2, ""), s: 0, bad: "missing" };
		expect(says({ ...WHOLE, d: gone })).toEqual({});
		expect(sums.isAll(headOf(WHOLE), of({ ...WHOLE, d: gone }))).toBe(true);
	});

	it("vouches for the name of each record it counts, and for none in doubt or under a head with the mark", () => {
		const names = (all: All, more: Payload = {}, isServers = true) => {
			const payload = { ...headOf(WHOLE), ...more };
			const found = sums.vouched({ payload, isServers }, of(all));
			return found && Object.fromEntries(found);
		};
		const ALL = { a: n("A"), b: n("B"), c: n("C") };
		expect(names(WHOLE)).toEqual(ALL);
		expect(names({ ...WHOLE, b: hurt(5, n("B")) })).toEqual(ALL);
		// The one it counts, and not the one the server gave in its place.
		const b = hurt(5, n("X"), [5, n("B")]);
		expect(names({ ...WHOLE, b })).toEqual(ALL);
		expect(names({ ...WHOLE, b: hurt(5, n("X")) })).toBeNull();
		for (const unproven of ["", n("H")])
			expect(names(WHOLE, { unproven })).toBeNull();
		// By another head than the server's it may be an older vault that adds up.
		expect(names(WHOLE, {}, false)).toBeNull();
	});

	it("a head is the very one the server has by its name and its number", () => {
		const given = { version: 4, payload: {}, seal: n("H") };
		const isServers = (s: number, name: string) =>
			asGiven(given, { s, seal: { name, seen: [] } }).isServers;
		expect(isServers(4, n("H"))).toBe(true);
		expect(isServers(5, n("H"))).toBe(false);
		expect(isServers(4, n("K"))).toBe(false);
	});

	it("whether every record is there goes by the versions alone", () => {
		const isAll = (all: All) => sums.isAll(headOf(WHOLE), of(all));
		expect(isAll({ ...WHOLE, b: hurt(5, n("X")) })).toBe(true);
		expect(isAll({ ...WHOLE, b: hurt(6, n("B")) })).toBe(false);
		const { b: _b, ...less } = WHOLE;
		expect(isAll(less)).toBe(false);
	});
});

describe("the sums of the next head", () => {
	const next = (
		all: All,
		writes: { id: string; seal: string }[],
		{ head = headOf(WHOLE), isServers = true } = {},
	) => sums.after({ payload: head, isServers }, of(all), writes);

	it("are what the vault holds then, by the written records alone", () => {
		const made = next(WHOLE, [
			{ id: "b", seal: n("N") },
			{ id: "d", seal: n("D") },
		]);
		const then = { ...WHOLE, b: good(6, n("N")), d: good(1, n("D")) };
		expect(made).toEqual({ sums: headOf(then), isAnew: false });
	});

	it("keep a difference that nobody can explain: a phone with the true rows still finds that they fit", () => {
		const { c: _c, ...less } = WHOLE;
		const swapped = { ...WHOLE, c: good(2, n("Z")) };
		const write = [{ id: "a", seal: n("N") }];
		const then = { ...WHOLE, a: good(2, n("N")) };
		for (const seen of [less, swapped])
			expect(next(seen, write)).toEqual({
				sums: headOf(then),
				isAnew: false,
			});
	});

	it("over a damaged record in a whole vault take off the sealing that was counted, and mend its number", () => {
		const write = [{ id: "b", seal: n("N") }];
		// Its nonce and its number are gone, and this phone has the very copy.
		const all = { ...WHOLE, b: hurt(9, n("X"), [5, n("B")]) };
		const then = { ...WHOLE, b: good(10, n("N")) };
		expect(next(all, write)).toEqual({ sums: headOf(then), isAnew: false });
	});

	it("are made anew over a record whose sealing nobody knows, and without a head to go on from", () => {
		const all = { ...WHOLE, b: hurt(5, n("X")) };
		const write = [{ id: "b", seal: n("N") }];
		const then = headOf({ ...WHOLE, b: good(6, n("N")) });
		expect(next(all, write)).toEqual({ sums: then, isAnew: true });
		expect(sums.after(null, of(WHOLE), [])).toEqual({
			sums: headOf(WHOLE),
			isAnew: true,
		});
		// Another record beside it: the difference stays, and nobody is asked.
		const other = next(all, [{ id: "a", seal: n("N") }]);
		expect(other.isAnew).toBe(false);
		// A head that lacks one of the two has nothing to go on from either.
		const { sum: _sum, ...half } = headOf(WHOLE);
		expect(next(WHOLE, [], { head: half }).isAnew).toBe(true);
	});
});
