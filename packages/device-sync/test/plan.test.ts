/**
 * What an action's changes put in an upload: of a row the server keeps, only
 * the person's own columns, and only while they say something.
 */
import { expect, it } from "vitest";
import type { Held } from "../src/held";
import { EMPTY_PLAN, type Plan, withChanges } from "../src/plan";
import { NO_SEALING } from "../src/sealing";
import type { RowChange } from "../src/types";

const EXPENSE = {
	id: "e",
	description: "Dinner",
	amount: "10",
	categoryId: null as string | null,
	updatedAt: "2026-10-14T00:00:00.000Z",
};
const LINK = {
	table: "SharedTransaction",
	row: { id: "e", categoryId: "food" },
};
const held = (p: Held["p"]) =>
	new Map([["e", { v: 1, s: 1, seal: NO_SEALING, own: null, p }]]);
const plan = (change: Partial<RowChange>, of = new Map<string, Held>()) =>
	withChanges(
		EMPTY_PLAN,
		[
			{
				table: "SharedTransaction",
				id: "e",
				before: EXPENSE,
				after: EXPENSE,
				...change,
			},
		],
		(_table, id) => id,
		of,
		() => true,
		() => ({}),
	);
const writes = (planned: ReturnType<typeof plan>) =>
	[...(planned as Plan).writes.values()].map(({ payload }) => payload);

it("sends the category of a shared expense and nothing else of the row", () => {
	expect(writes(plan({ after: { ...EXPENSE, categoryId: "food" } }))).toEqual([
		{ ...LINK, times: {} },
	]);
});

it("deletes the record when the row says nothing of the person's any more, and makes none for a row that never did", () => {
	const before = { ...EXPENSE, categoryId: "food" };
	expect(writes(plan({ before }, held(LINK)))).toEqual([
		{ table: "SharedTransaction", id: "e", deleted: true, times: {} },
	]);
	expect(writes(plan({ before }))).toEqual([]);
	const touched = { ...EXPENSE, updatedAt: "2026-10-15T00:00:00.000Z" };
	expect(writes(plan({ after: touched }))).toEqual([]);
});

it("refuses a personal action that would change, make or delete what the server keeps", () => {
	const refused = { code: "not_sealed", data: { table: "SharedTransaction" } };
	for (const change of [
		{ after: { ...EXPENSE, categoryId: "food", amount: "11" } },
		{ before: null, after: { ...EXPENSE, categoryId: "food" } },
		{ after: null },
	])
		expect(plan(change)).toMatchObject(refused);
	// The settings of the profile page stay with the profile, on the server.
	const page = { id: "p", userId: "me", page: "PROFILE", settings: {} };
	expect(
		plan({ table: "UserPageSetting", id: "p", before: null, after: page }),
	).toMatchObject({ code: "not_sealed" });
});
