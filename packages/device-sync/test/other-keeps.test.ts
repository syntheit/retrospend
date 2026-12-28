/** Which Keeps stand, by the journal (src/other-keeps.ts). */
import { expect, it } from "vitest";
import type { Entry } from "../src/action-log";
import { standingKeeps } from "../src/other-keeps";
import type { Outcome, SetAsideRow } from "../src/types";

const ok = (value: unknown): Outcome => ({ ok: true, value });
const refused: Outcome = {
	ok: false,
	error: { code: "changed_since", status: 409 },
};
const row = (change: SetAsideRow["change"]): SetAsideRow => ({
	record: "r",
	table: "Category",
	rowId: "trips",
	change,
	mine: change === "added" ? { id: "trips" } : null,
	was: change === "removed" ? { id: "trips" } : null,
	madeAt: [],
});
const entry = (
	n: number,
	key: string,
	route: string,
	outcome: Outcome,
	more: Partial<Entry> = {},
): Entry => ({
	n,
	zone: "UTC",
	outcome,
	action: {
		key,
		route: route.split("."),
		input: { rows: [row("added")], parents: [] },
		at: `2026-12-24T12:0${n}:00.000Z`,
		seed: "",
	},
	...more,
});
const token = JSON.stringify({ rows: [row("removed")], parents: [] });
const kept = entry(1, "keep", "sync.keep", ok({ undo: token }));
const undone = (outcome: Outcome) =>
	entry(2, "undo", "sync.undo", outcome, {
		undoes: { key: "keep", token: "undo" },
	});
const asked = entry(3, "asked", "sync.undo", ok({}));
const standing = (...entries: Entry[]) =>
	standingKeeps(
		{ entries: new Map(entries.map((e) => [e.action.key, e])) },
		asked,
		(e) => e.outcome,
	);

it("a Keep stands with the rows it chose and put in, until it is taken back", () => {
	const name = new Set(["Category:trips"]);
	expect(standing(kept)).toEqual([
		{ at: kept.action.at, chosen: name, put: name },
	]);
	expect(standing(kept, undone(ok({})))).toEqual([]);
});

it("an undo that was refused leaves the Keep standing", () => {
	expect(standing(kept, undone(refused))).toHaveLength(1);
});

it("a Keep that was refused does not stand, nor one that came after", () => {
	expect(standing({ ...kept, outcome: refused })).toEqual([]);
	expect(standing(asked, { ...kept, n: 4 })).toEqual([]);
});
