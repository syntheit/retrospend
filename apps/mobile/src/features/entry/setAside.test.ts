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
