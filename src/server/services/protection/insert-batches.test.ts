import { describe, expect, it } from "vitest";
import { insertBatches } from "./insert-batches";

/** A row whose JSON is `length` long. */
const row = (length: number) => ({ t: "x".repeat(length - 8) });
const sizes = (lengths: number[], caps: { rows: number; bytes: number }) =>
	[...insertBatches(lengths.map(row), caps)].map((batch) =>
		batch.map((r) => JSON.stringify(r).length),
	);

describe("insertBatches", () => {
	it("starts a new batch at either cap, and keeps the order", () => {
		expect(sizes([10, 11, 12], { rows: 2, bytes: 1_000 })).toEqual([
			[10, 11],
			[12],
		]);
		expect(sizes([40, 60, 10, 91, 9], { rows: 9, bytes: 100 })).toEqual([
			[40, 60],
			[10],
			[91, 9],
		]);
	});

	it("sends a row longer than the cap alone, and nothing for no rows", () => {
		expect(sizes([20, 500, 20], { rows: 9, bytes: 100 })).toEqual([
			[20],
			[500],
			[20],
		]);
		expect(sizes([], { rows: 9, bytes: 100 })).toEqual([]);
	});

	it("takes the values a row is stored with", () => {
		const stored = { at: new Date(0), units: 12n, amount: "1.5", note: null };
		expect([...insertBatches([stored])]).toEqual([[stored]]);
	});
});
