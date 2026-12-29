/** What a phone's copy is to a version that was written without knowing it. */
import { expect, it } from "vitest";
import { markOf } from "../src/mend";
import {
	gapAfter,
	mendedIn,
	originOf,
	overIn,
	standing,
	withGap,
} from "../src/mended";
import type { Payload } from "../src/records";

const row: Payload = { table: "Expense", row: { id: "x" } };
const from = (copy: number, at: number, gap?: [number, number]): Payload => ({
	...row,
	mended: { from: copy, at, ...(gap && { gap }) },
});

it("goes on top only when it is newer than the copy that was put back", () => {
	const put = from(5, 8, [1, 7]);
	expect(standing({ v: 6, p: row }, 8, put)).toBe("newer");
	// Unknown to whoever wrote it, and older all the same.
	expect(standing({ v: 3, p: row }, 8, put)).toBe("covered");
	expect(standing({ v: 6, p: row }, 9, put)).toBe("covered");
	// The same copy, one it had, and none.
	expect(standing({ v: 5, p: row }, 8, put)).toBeNull();
	expect(standing({ v: 1, p: row }, 8, put)).toBeNull();
	expect(standing({ v: 6, p: null }, 8, put)).toBeNull();
	expect(standing({ v: 6, p: row }, 8, from(5, 8))).toBeNull();
	// One that was put back itself is as old as what it was made from.
	expect(standing({ v: 7, p: from(4, 7, [4, 6]) }, 8, put)).toBe("covered");
});

it("leaves open what neither copy had", () => {
	expect(gapAfter({ v: 3, p: row }, 3)).toBeUndefined();
	expect(gapAfter({ v: 2, p: row }, 3)).toEqual([2, 3]);
	expect(gapAfter({ v: 4, p: from(2, 4, [2, 3]) }, 6)).toEqual([2, 6]);
	expect(gapAfter({ v: 6, p: from(2, 4, [2, 3]) }, 6)).toEqual([2, 3]);
	expect(originOf({ v: 6, p: from(2, 4) })).toBe(6);
	expect(originOf({ v: 4, p: from(2, 4) })).toBe(2);
});

it("reads nothing from a mark that is none", () => {
	for (const mended of [null, "x", { from: -1, at: 2 }, { from: 1 }])
		expect(mendedIn({ ...row, mended } as Payload)).toBeNull();
	for (const gap of [[3, 3], [4, 2], [1], "x"])
		expect(
			mendedIn({ ...row, mended: { from: 1, at: 2, gap } } as Payload),
		).toEqual({ from: 1, at: 2 });
});

it("the sealing it went over stays as long as the gap does, and is one or is not there", () => {
	const over = "-_".repeat(16);
	const open = withGap(from(1, 4), [1, 3], over);
	expect(open.mended).toEqual({ from: 1, at: 4, gap: [1, 3], over });
	expect(overIn(open)).toBe(over);
	// A later copy with the same gap still names it; another damage names its own.
	expect(withGap(open, [1, 3]).mended).toEqual(open.mended);
	expect(overIn(withGap(open, [1, 9], "A".repeat(32)))).toBe("A".repeat(32));
	expect(withGap(open, undefined).mended).toEqual({ from: 1, at: 4 });
	for (const none of ["", "short", 7 as never])
		expect(overIn(withGap(from(1, 4), [1, 3], none))).toBeUndefined();
});

it("the mark of a head names what the first one went over, and nobody takes it off or gives it another name", () => {
	expect(markOf({}, undefined)).toEqual({});
	expect(markOf(null, "A")).toEqual({ unproven: "A" });
	// Over a head without a name it says that, and that is a mark too.
	expect(markOf(null, "")).toEqual({ unproven: "" });
	for (const first of ["", "A"])
		for (const over of ["B", "", undefined])
			expect(markOf({ unproven: first }, over)).toEqual({ unproven: first });
});
