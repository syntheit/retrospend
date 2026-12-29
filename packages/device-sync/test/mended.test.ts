/** What a phone's copy is to a version that was written without knowing it. */
import { expect, it } from "vitest";
import { markOf } from "../src/mend";
import {
	gapAfter,
	mendedIn,
	missedIn,
	originOf,
	standing,
	withGap,
} from "../src/mended";
import type { Payload } from "../src/records";

const row: Payload = { table: "Expense", row: { id: "x" } };
const from = (copy: number, at: number, gap?: [number, number]): Payload => ({
	...row,
	mended: { from: copy, at, ...(gap && { gap }) },
});

const copy = (v: number, p: Payload | null = row, name = "mine") => ({
	...{ v, p, name },
});
const X = "X".repeat(32);

it("goes on top only when it is newer than the copy that was put back", () => {
	const put = from(5, 8, [1, 7]);
	expect(standing(copy(6), 8, put)).toBe("newer");
	// Unknown to whoever wrote it, and older all the same.
	expect(standing(copy(3), 8, put)).toBe("covered");
	expect(standing(copy(6), 9, put)).toBe("covered");
	// The same copy, one it had, and none.
	expect(standing(copy(5), 8, put)).toBeNull();
	expect(standing(copy(1), 8, put)).toBeNull();
	expect(standing(copy(6, null), 8, put)).toBeNull();
	expect(standing(copy(6), 8, from(5, 8))).toBeNull();
	// One that was put back itself is as old as what it was made from.
	expect(standing(copy(7, from(4, 7, [4, 6])), 8, put)).toBe("covered");
});

it("the very sealing that is missed is known by its name, where the numbers were too low", () => {
	const put: Payload = {
		...row,
		mended: { from: 1, at: 3, gap: [1, 2], over: X },
	};
	expect(standing(copy(5, row, X), 3, put)).toBe("newer");
	expect(standing(copy(5, row, X), 4, put)).toBe("covered");
	expect(standing(copy(5), 3, put)).toBeNull();
	// One that is as old as what is there has nothing more to say; nor has one of no known age.
	expect(standing(copy(2, from(1, 2), X), 3, put)).toBe("covered");
	expect(standing(copy(0, row, X), 3, put)).toBeNull();
});

it("leaves open what neither copy had", () => {
	expect(gapAfter(copy(3), { upTo: 3 })).toBeUndefined();
	expect(gapAfter(copy(2), { upTo: 3 })).toEqual({ gap: [2, 3] });
	expect(gapAfter(copy(4, from(2, 4, [2, 3])), { upTo: 6 })).toEqual({
		gap: [2, 6],
	});
	expect(gapAfter(copy(6, from(2, 4, [2, 3])), { upTo: 6 })).toEqual({
		gap: [2, 3],
	});
	expect(originOf({ v: 6, p: from(2, 4) })).toBe(6);
	expect(originOf({ v: 4, p: from(2, 4) })).toBe(2);
});

it("where the newest is named, only that very sealing closes the gap, whatever the numbers say", () => {
	const missed = { upTo: 3, over: X };
	for (const v of [2, 3, 9])
		expect(gapAfter(copy(v), missed), String(v)).toEqual({
			gap: [v, Math.max(3, v + 1)],
			over: X,
		});
	expect(gapAfter(copy(2, row, X), missed)).toBeUndefined();
	// What that copy itself left open stays, by the name it has there.
	const own: Payload = {
		...row,
		mended: { from: 1, at: 4, gap: [1, 3], over: "Y".repeat(32) },
	};
	expect(gapAfter(copy(4, own, X), missed)).toEqual({
		gap: [1, 3],
		over: "Y".repeat(32),
	});
	expect(missedIn(own)).toEqual({ upTo: 3, over: "Y".repeat(32) });
	expect(missedIn(from(1, 4))).toBeUndefined();
});

it("reads nothing from a mark that is none", () => {
	for (const mended of [null, "x", { from: -1, at: 2 }, { from: 1 }])
		expect(mendedIn({ ...row, mended } as Payload)).toBeNull();
	for (const gap of [[3, 3], [4, 2], [1], "x"])
		expect(
			mendedIn({ ...row, mended: { from: 1, at: 2, gap } } as Payload),
		).toEqual({ from: 1, at: 2 });
});

it("the name goes with the gap, and is one or is not there", () => {
	const over = "-_".repeat(16);
	const open = withGap(from(1, 4), { gap: [1, 3], over });
	expect(open.mended).toEqual({ from: 1, at: 4, gap: [1, 3], over });
	expect(withGap(open, undefined).mended).toEqual({ from: 1, at: 4 });
	for (const none of ["", "short", 7 as never]) {
		expect(gapAfter(copy(1), { upTo: 3, over: none })).toEqual({
			gap: [1, 3],
		});
		const said: Payload = {
			...row,
			mended: { from: 1, at: 4, gap: [1, 3], over: none },
		};
		expect(missedIn(said)).toEqual({ upTo: 3 });
	}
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
