import { wordsOf } from "./setAside";

const row = (change: string, mine: object | null, was: object | null = null) =>
	({ table: "X", change, mine, was }) as never;
const TAXI = {
	title: "Taxi",
	amount: "12.73333333",
	currency: "USD",
	date: "2026-10-05T12:00:00.000Z",
};

it("tells a choice by the row that has a name, and does not count what only follows from it", () => {
	const leg = { amount: "-12.73", currency: "USD", date: TAXI.date };
	expect(wordsOf({ rows: [row("added", leg), row("added", TAXI)] })).toEqual({
		name: "Taxi",
		money: { minor: 1273, currency: "USD" },
		day: "2026-10-05",
		more: 0,
		lost: "added",
	});
});

it("a deletion is told by the row the server has again", () => {
	expect(wordsOf({ rows: [row("removed", null, TAXI)] })).toMatchObject({
		name: "Taxi",
		lost: "removed",
	});
});

it("a budget or a group tells a choice, whatever comes before it, and what is in it is counted", () => {
	const of = (table: string, name: string) =>
		({ table, change: "added", mine: { name }, was: null }) as never;
	const jar = of("Envelope", "Food");
	const group = of("EnvelopeGroup", "Needs");
	expect(wordsOf({ rows: [jar, group] })).toMatchObject({
		name: "Needs",
		more: 1,
	});
	const trip = of("BudgetBook", "Trip");
	expect(wordsOf({ rows: [jar, group, trip] })).toMatchObject({
		name: "Trip",
		more: 2,
	});
	expect(wordsOf({ rows: [jar, of("Envelope", "Rent")] }).name).toBe("Food");
});

it("says nothing it does not know", () => {
	expect(wordsOf({ rows: [row("edited", { month: 202610 })] })).toEqual({
		name: null,
		money: null,
		day: null,
		more: 0,
		lost: "edited",
	});
	expect(wordsOf({ rows: [] }).name).toBeNull();
});
