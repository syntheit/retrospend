import { describe, expect, it } from "vitest";
import { hasContent } from "./content";

const zero = { minor: 0, currency: "ARS" };

describe("an answer with content", () => {
	it.each([
		[{ items: [{ title: "Coffee" }], nextCursor: null }],
		[{ duplicate: true, expenseId: null }],
		[{ total: { minor: 5, currency: "ARS" } }],
		[{ changes: [{ id: "spent" }], unchanged: [] }],
		[{ changes: [], detail: { kind: "expense.deleteMany", deleted: 2 } }],
	])("%j has some", (body) => {
		expect(hasContent(body)).toBe(true);
	});

	it.each([
		[null],
		[[]],
		[{ items: [], nextCursor: null }],
		[{ duplicate: false, expenseId: null }],
		[{ total: zero, rows: [zero] }],
		// What did not move is no figure moved.
		[{ changes: [], unchanged: [{ id: "spent", lines: [{ minor: 5 }] }] }],
		[{ changes: [], detail: { kind: "transfer.delete" } }],
	])("%j has none", (body) => {
		expect(hasContent(body)).toBe(false);
	});
});
