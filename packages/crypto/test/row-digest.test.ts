// The digest both sides of turning protection on and off compare. The pinned
// values come from Python's hashlib (blake2b, digest_size=32) over the bytes the
// header of row-digest.ts names, not from this library.
import { beforeAll, describe, expect, it } from "vitest";
import type { Primitives } from "../src/primitives";
import { rowPrint, rowsDigest } from "../src/row-digest";
import { createWebPrimitives } from "../src/web";

let p: Primitives;
beforeAll(async () => {
	p = await createWebPrimitives();
});

const lunch = { title: "Café \u{1F35D}", amount: "12.5", id: "e1" };
const rent = { id: "e2", title: "Rent", amount: "900" };

describe("the digest of a set of rows", () => {
	it("is the pinned value, whatever order the columns and the rows come in", () => {
		const a = rowPrint(p, ["Expense", "e1"], lunch);
		const b = rowPrint(p, ["Expense", "e2"], rent);
		expect(a).toBe("qbkZ1mPH8oY-3gfS1CM7169LA5WusV4Vi13KkANzx14");
		expect(
			rowPrint(p, ["Expense", "e1"], {
				id: "e1",
				amount: "12.5",
				title: lunch.title,
			}),
		).toBe(a);
		expect(rowsDigest(p, [a, b])).toBe(
			"b6vUIdyr8O-sTMsm2U-A43-MshlyMFK39q81K6DVasM",
		);
		expect(rowsDigest(p, new Set([b, a]))).toBe(rowsDigest(p, [a, b]));
	});

	it("changes when a value, the table, the key or the number of rows does", () => {
		const a = rowPrint(p, ["Expense", "e1"], lunch);
		const all = rowsDigest(p, [a]);
		for (const other of [
			rowPrint(p, ["Expense", "e1"], { ...lunch, amount: "12.51" }),
			rowPrint(p, ["Expense", "e1"], { ...lunch, amount: null }),
			rowPrint(p, ["Budget", "e1"], lunch),
			rowPrint(p, ["Expense", "e3"], lunch),
			rowPrint(p, ["Expense", "e", "1"], lunch),
		])
			expect(rowsDigest(p, [other])).not.toBe(all);
		expect(rowsDigest(p, [])).not.toBe(all);
		expect(rowsDigest(p, [a, a])).not.toBe(all);
	});
});
