/** What the database deletes along with a row that a Keep, or the undo of one, takes out. */
import type { RecordModel } from "@retrospend/api-contract/protection-inventory";
import type { WireRow } from "@retrospend/api-contract/protection-rows";
import { describe, expect, it } from "vitest";
import type { PrismaClient } from "~prisma";
import { isAsWanted, keepRows } from "../src/keep";
import { rowIdOf } from "../src/records";
import type { SetAsideRow } from "../src/types";
import { newDeviceDb } from "./fake-db";
import { memoryBackend } from "./memory-vault";
import { newWorld } from "./world";

const BUDGET: readonly string[] = ["BudgetBook", "Envelope", "BudgetMovement"];
/** The person's rows in a database, and a run that takes some of them out. */
async function opened() {
	const w = await newWorld(await memoryBackend());
	const db = newDeviceDb();
	db.load(w.shared);
	db.load(w.rows.map(({ table, row }) => ({ table, id: "", row })));
	const client = db.client as unknown as PrismaClient;
	const out = (tables: readonly string[], how: { isUndo?: true }) => {
		const rows = w.rows
			.filter(({ table }) => tables.includes(table))
			.map(
				({ table, row }): SetAsideRow => ({
					record: `${table}:${row.id}`,
					table: table as RecordModel,
					rowId: rowIdOf(table as RecordModel, row as WireRow),
					change: "removed",
					mine: null,
					was: row,
					madeAt: [],
				}),
			);
		const input = { rows, parents: [], ...how };
		return keepRows(db, input, "2026-12-26T00:00:00.000Z", {
			isUnknown: () => false,
			move: async () => ({ ok: true, value: null }),
			undoing: { isChosen: () => false, isIncomplete: false },
		}).then(({ outcome }) => outcome);
	};
	return { w, db, client, out };
}
const USED = { ok: false, error: { code: "still_used" } };

describe("taking rows out", () => {
	it.each([
		["an undo", { isUndo: true }],
		["a kept deletion", {}],
	] as const)(
		"%s takes a whole budget out, with what the app made of it since",
		async (_, how) => {
			const { w, client, out } = await opened();
			const bookId = w.id.book as string;
			await client.budgetRowValue.create({
				data: { bookId, key: "k", minor: 5n, approximate: false },
			});
			await client.monthClose.create({
				data: { bookId, month: 202611, summary: {} },
			});
			expect(await out(BUDGET, how)).toMatchObject({ ok: true });
			expect(await client.budgetBook.count()).toBe(0);
			expect(await client.monthClose.count()).toBe(0);
		},
	);

	it("an undo takes nothing along that somebody made: a link, or an envelope", async () => {
		const { w, client, out } = await opened();
		expect(await out(["BudgetBook"], { isUndo: true })).toMatchObject(USED);
		await client.envelopeCategory.create({
			data: {
				bookId: w.id.book as string,
				envelopeId: w.id.food as string,
				categoryId: w.id.red as string,
			},
		});
		expect(await out(["Category"], { isUndo: true })).toMatchObject(USED);
		expect(await client.envelope.count()).toBe(2);
		expect(await client.category.count()).toBe(2);
	});

	it("a lost deletion that is kept takes along what it took the first time", async () => {
		const { w, client, out } = await opened();
		await client.envelopeCategory.create({
			data: {
				bookId: w.id.book as string,
				envelopeId: w.id.food as string,
				categoryId: w.id.red as string,
			},
		});
		expect(await out(["Category"], {})).toMatchObject({ ok: true });
		expect(await client.category.count()).toBe(0);
		expect(await client.envelopeCategory.count()).toBe(0);
	});
});

it("rows are as a choice wants them when each it is about is there, changed or gone, whatever only came along", async () => {
	const { w, db } = await opened();
	const lunch = w.rows.find((r) => r.row.id === w.id.lunch)?.row as object;
	const about = (
		change: SetAsideRow["change"],
		id: string | undefined,
		more: Partial<SetAsideRow> = {},
	): SetAsideRow => {
		const row = { ...lunch, id };
		const sides = { mine: change === "removed" ? null : row, was: row };
		const base = { record: "r", table: "Expense" as const, rowId: `${id}` };
		return { ...base, change, ...sides, madeAt: [], ...more };
	};
	const is = (...rows: SetAsideRow[]) => isAsWanted(db, { rows, parents: [] });
	const { lunch: here } = w.id;
	expect(await is(about("added", here), about("removed", "gone"))).toBe(true);
	expect(await is(about("added", here), about("added", "gone"))).toBe(false);
	expect(await is(about("removed", here))).toBe(false);
	const edited = (title: string) =>
		about("edited", here, {
			mine: { ...lunch, title },
			columns: ["title"],
		});
	expect(await is(edited("Lunch"))).toBe(true);
	expect(await is(edited("Dinner"))).toBe(false);
	expect(await is(about("added", "gone", { brought: true }))).toBe(true);
	const close = { table: "MonthClose" as const, mine: { id: "november" } };
	expect(await is(about("added", "november", close))).toBe(true);
});
