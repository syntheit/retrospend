// Whether a key set is the one this phone made (src/client/made-set.ts).
import { describe, expect, it } from "vitest";
import { toBase64Url } from "../src";
import { isDateOf, isMadeHere, readMadeSet } from "../src/client";

const key = (fill: number) => new Uint8Array(32).fill(fill);
const DATE = "2026-12-24T10:00:00.000Z";
const made = { publicKey: toBase64Url(key(1)), createdAt: DATE };

describe("the record", () => {
	it("reads back as it was written, and anything else as none", () => {
		expect(readMadeSet(JSON.stringify(made))).toEqual(made);
		for (const text of [
			null,
			"",
			"null",
			"{",
			"1",
			JSON.stringify({ createdAt: DATE }),
			JSON.stringify({ ...made, publicKey: "AAAA" }),
			JSON.stringify({ publicKey: made.publicKey }),
		])
			expect(readMadeSet(text), String(text)).toBeNull();
	});

	it("fits the keys of its own set only", () => {
		const mine = { publicKey: key(1), createdAt: DATE };
		expect(isMadeHere(made, mine)).toBe(true);
		expect(isMadeHere(made, { ...mine, publicKey: key(2) })).toBe(false);
		expect(
			isMadeHere(made, { ...mine, createdAt: "2026-12-24T10:00:01.000Z" }),
		).toBe(false);
		expect(isMadeHere(null, mine)).toBe(false);
		expect(
			isMadeHere(null, { publicKey: new Uint8Array(0), createdAt: DATE }),
		).toBe(false);
	});

	it("tells a set by its date before the keys are open", () => {
		expect(isDateOf(made, DATE)).toBe(true);
		expect(isDateOf(made, "2026-12-25T10:00:00.000Z")).toBe(false);
		for (const no of [undefined, null, "", "x"])
			expect(isDateOf(made, no)).toBe(false);
		expect(isDateOf(null, DATE)).toBe(false);
		expect(isDateOf({ ...made, createdAt: "x" }, "x")).toBe(false);
	});
});
