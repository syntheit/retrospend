import {
	type ColumnType,
	type RecordModel,
	recordSpec,
} from "@retrospend/api-contract/protection-inventory";
import type { FullRow } from "@retrospend/device-sync/types";
import { expect, it } from "vitest";
import { holdTogether } from "./hold-together";

const EMPTY: Readonly<Record<string, unknown>> = {
	Boolean: false,
	Int: 0,
	DateTime: "2026-03-04T05:06:07.000Z",
	Date: "2026-03-04T00:00:00.000Z",
	Json: {},
	"String[]": [],
};
const emptyOf = (type: ColumnType) =>
	type.endsWith("?")
		? null
		: type.startsWith("Decimal")
			? "0"
			: (EMPTY[type] ?? "x");
/** A row as the phone's database gives it, with a column that no record has. */
const row = (table: RecordModel, id: string, of: object = {}): FullRow => ({
	table,
	id,
	row: {
		...Object.fromEntries(
			Object.entries(recordSpec(table).columns).map(([name, type]) => [
				name,
				emptyOf(type),
			]),
		),
		id,
		...of,
	},
});
const inBook = { bookId: "book" };
const user = row("User", "me", { defaultRateTypes: { ARS: "blue" } });
const book = row("BudgetBook", "book", {
	createdById: "me",
	currency: "ARS",
	startMonth: 202603,
	monthStartDay: 5,
	defaultEnvelopeId: "rest",
});
const member = row("BudgetMember", "m", { ...inBook, userId: "me" });
const period = row("BookPeriod", "p", { ...inBook, fromMonth: 202603 });
const food = row("Envelope", "food", inBook);
const rest = row("Envelope", "rest", inBook);
const moved = row("BudgetMovement", "moved", {
	...inBook,
	fromEnvelopeId: "rest",
	toEnvelopeId: "food",
});
const rule = row("IncomeRule", "rule", { ...inBook, envelopeId: "food" });
const dinner = row("SharedTransaction", "dinner", {
	categoryId: "out",
	description: "Dinner with Bob",
});
const out = row("Category", "out", { userId: "me" });
const all = [user, book, member, period, food, rest, moved, rule, dinner, out];

const editsOf = (...lost: FullRow[]) =>
	holdTogether(
		{
			all: (table) => all.filter((r) => r.table === table && !lost.includes(r)),
		},
		{ userId: "me", defaultName: "Everything else" },
	);

it("changes nothing when nothing is lost", () => {
	expect(editsOf()).toEqual({ put: [], drop: [], made: [] });
});

it("a row stays without the lost one it names, or goes with it", () => {
	expect(editsOf(food)).toEqual({
		put: [{ ...moved, row: { ...moved.row, toEnvelopeId: null } }],
		drop: [{ table: "IncomeRule", id: "rule" }],
		made: [],
	});
});

it("a budget gets a default envelope, a member and a first month in place of lost ones, in the person's words and rate type", () => {
	const { put, drop, made } = editsOf(rest, member, period);
	expect(drop).toEqual([]);
	// No record is behind any of them (device-sync, left.ts).
	expect(made).toEqual(put);
	expect(put.map((r) => [r.table, r.id])).toEqual([
		["Envelope", "rest"],
		["BudgetMember", "book"],
		["BookPeriod", "book"],
	]);
	expect(put[0]?.row).toMatchObject({ name: "Everything else", ...inBook });
	expect(put[2]?.row).toMatchObject({ fromMonth: 202603, rateType: "blue" });
});

it("a row others see too stays whole, and only the person's own part of it goes", () => {
	expect(editsOf(out)).toEqual({
		put: [{ ...dinner, row: { ...dinner.row, categoryId: null } }],
		drop: [],
		made: [],
	});
});
