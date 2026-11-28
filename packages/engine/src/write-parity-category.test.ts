/**
 * An acked category entry held to the row a pull brought, by the columns the
 * conformance suite holds equal. A pulled "Food" at version 2 (teal, counted
 * by default) is edited on the device: color red and the count default off,
 * which the server moves once (one trigger bump) to version 3. The answer names
 * that version, which the device never counts itself. A rename moves the
 * version too, and the compare never sees a name.
 */
import { describe, expect, it } from "vitest";
import { seededCategoryStore } from "./category-conformance";
import { ARS, uuid } from "./category-vector-types";
import { bookIn } from "./device/book";
import { type PendingChange, readOverlaid } from "./device/pending";
import type { MemoryStore } from "./memory-store";
import { compareEntry, type WriteVerdict } from "./write-parity";

const NOW = Date.parse("2026-11-10T15:00:00.000Z");
const FOOD = uuid(1);
const GIFTS = uuid(3);

async function pulledAfterEdit() {
	const store = await seededCategoryStore({
		seed: ARS,
		categories: [
			{ id: FOOD, name: "Food", color: "teal", kind: "EXPENSE", version: 2 },
		],
	});
	const booked = await readOverlaid(store, [], 0, (tx) =>
		bookIn(
			tx,
			{
				kind: "categoryUpdate",
				body: { id: FOOD, color: "red", excludeByDefault: true },
			},
			{},
			NOW,
		),
	);
	// The pull brings the server's row: the same columns, the server's version.
	await store.transaction((tx) => {
		for (const c of booked.changes)
			if (c.table === "categories" && c.after) {
				const stored = tx.get("categories", c.id);
				if (stored) tx.put("categories", { ...stored, ...c.after, version: 3 });
			}
	});
	return { store, changes: booked.changes };
}

const compare = (
	store: MemoryStore,
	changes: readonly PendingChange[],
	version: string | null = "3",
) => compareEntry(store, changes, { bookedAt: NOW, version });

const outcome = (verdicts: WriteVerdict[], id: string) =>
	verdicts.find((v) => v.id === id);

describe("compareEntry of a category entry", () => {
	it("matches the row the pull brought, holding no name and no version", async () => {
		const { store, changes } = await pulledAfterEdit();
		expect(compare(store, changes)).toEqual([{ id: FOOD, outcome: "match" }]);
	});

	it("names the column that differs: the server made it another color", async () => {
		const { store, changes } = await pulledAfterEdit();
		await store.transaction((tx) => {
			const row = tx.get("categories", FOOD);
			if (row) tx.put("categories", { ...row, color: "blue" });
		});
		expect(compare(store, changes)).toEqual([
			{ id: FOOD, outcome: "differs", fields: ["color"] },
		]);
	});

	it("names each differing column: the count default and the icon", async () => {
		const { store, changes } = await pulledAfterEdit();
		await store.transaction((tx) => {
			const row = tx.get("categories", FOOD);
			if (row)
				tx.put("categories", { ...row, excludeByDefault: false, icon: "cart" });
		});
		expect(outcome(compare(store, changes), FOOD)).toEqual({
			id: FOOD,
			outcome: "differs",
			fields: ["icon", "excludeByDefault"],
		});
	});

	it("skips a row the ack's version does not name: another write came after", async () => {
		const { store, changes } = await pulledAfterEdit();
		await store.transaction((tx) => {
			const row = tx.get("categories", FOOD);
			if (row) tx.put("categories", { ...row, color: "blue", version: 4 });
		});
		expect(compare(store, changes)).toEqual([
			{ id: FOOD, outcome: "skipped", code: "changed_since" },
		]);
	});

	it("never matches an ack that names no version: a null version is no version", async () => {
		const { store, changes } = await pulledAfterEdit();
		expect(compare(store, changes, null)).toEqual([
			{ id: FOOD, outcome: "skipped", code: "changed_since" },
		]);
	});

	it("skips a category the pull no longer has", async () => {
		const { store, changes } = await pulledAfterEdit();
		await store.transaction((tx) => tx.delete("categories", FOOD));
		expect(compare(store, changes)).toEqual([
			{ id: FOOD, outcome: "skipped", code: "gone_already" },
		]);
	});

	it("holds a create to the row the server made, at version 0", async () => {
		const store = await seededCategoryStore({ seed: ARS, categories: [] });
		const booked = await readOverlaid(store, [], 0, (tx) =>
			bookIn(
				tx,
				{
					kind: "categoryCreate",
					body: { id: GIFTS, name: "Gifts", color: "pink", kind: "income" },
				},
				{},
				NOW,
			),
		);
		await store.transaction((tx) => {
			for (const c of booked.changes)
				if (c.table === "categories" && c.after)
					tx.put("categories", { ...c.after, name: "Gifts" });
		});
		expect(compare(store, booked.changes, "0")).toEqual([
			{ id: GIFTS, outcome: "match" },
		]);
		// The server made it an expense category: the kind is a column.
		await store.transaction((tx) => {
			const row = tx.get("categories", GIFTS);
			if (row) tx.put("categories", { ...row, kind: "EXPENSE" });
		});
		expect(compare(store, booked.changes, "0")).toEqual([
			{ id: GIFTS, outcome: "differs", fields: ["kind"] },
		]);
	});
});
