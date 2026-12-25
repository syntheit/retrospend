import { recordSpec } from "@retrospend/api-contract/protection-inventory";
import { describe, expect, it, vi } from "vitest";
import { requireOwnRows } from "./own-rows";

vi.mock("~/env", () => ({ env: {} }));
vi.mock("~/server/db", () => ({ db: {} }));

const db = { $queryRaw: vi.fn(async () => []) };
/** A row names nothing but what it is given. */
const expense = (row: Record<string, unknown>) => ({
	table: "Expense" as const,
	row: {
		...Object.fromEntries(
			Object.keys(recordSpec("Expense").refs).map((c) => [c, null]),
		),
		userId: "me",
		...row,
	},
});

describe("a part of a spread expense that stops the switch", () => {
	it("names its parent after its own id, which is what can be edited", async () => {
		vi.spyOn(console, "error").mockImplementation(() => undefined);
		const rows = [
			expense({ id: "whole" }),
			expense({ id: "part", parentId: "whole", categoryId: "his" }),
		];
		await expect(requireOwnRows(db as never, rows, "me")).rejects.toMatchObject(
			{
				rows: [{ table: "Expense", id: "part whole" }],
			},
		);
	});
});
