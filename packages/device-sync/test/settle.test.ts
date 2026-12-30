/** Which of the uploads in the journal is the stored one, when the head that named it is gone (src/settle.ts). */
import { expect, it } from "vitest";
import type { Batch } from "../src/action-log";
import type { Core } from "../src/core";
import type { Held, Merged } from "../src/held";
import type { Payload } from "../src/records";
import { createSettling } from "../src/settle";

const name = (letter: string) => ({ name: letter.repeat(32), seen: [] });
const lunch: Payload = { table: "Expense", row: { id: "e", title: "Lunch" } };
const head: Payload = { phones: {}, mended: { from: 1, at: 2 } };

/** Both were made on head 1 and give the row the same words as version 2. */
const batch = (id: string, letter: string, keys: string[], more = {}) =>
	({
		...{ id, base: 1, undo: [] },
		wrote: { r: { version: 2, payload: lunch, seal: name(letter) }, ...more },
		settles: keys.map((key) => ({ key, outcome: { ok: true, value: null } })),
	}) as unknown as Batch;
const OLD = batch("old try", "O", ["one"]);
const SECOND = {
	q: { version: 2, payload: lunch, seal: name("Q") },
};

/** What the pull shows to be stored, when it gives this of the row. */
/** `other`: of a second row that the later one wrote too. */
function storedWith(now: Partial<Held>, other?: Partial<Held>) {
	const later = batch("stored", "S", ["one", "two"], other && SECOND);
	const batches = new Map([OLD, later].map((one) => [one.id, one]));
	const core = {
		log: {
			...{ batches, phone: () => "me" },
			entries: new Map(["one", "two"].map((key) => [key, { key }])),
		},
		held: { records: new Map() },
		idOfHead: () => "head",
	} as unknown as Core;
	const record: Held = {
		...{ v: 2, s: 2, p: lunch, seal: name("S"), own: null },
		...now,
	};
	const merged = {
		changed: new Map<string, Held>([
			["r", record],
			...(other
				? [["q", { ...record, seal: name("Q"), ...other }] as const]
				: []),
		]),
		given: { version: 2, payload: head, seal: "" },
	} as unknown as Merged;
	return createSettling(core)
		.storedIn(merged)
		.map(({ id }) => id);
}

it("is the one whose sealing the vault has, and not an earlier try with the same words", () => {
	expect(storedWith({})).toEqual(["stored"]);
	expect(storedWith({ seal: name("O") })).toEqual(["old try"]);
	expect(storedWith({ seal: name("X") })).toEqual([]);
});

it("also where nobody can read that record any more, as long as it has its name", () => {
	const hurt = { v: 1, p: null, own: name("A"), bad: "altered" } as const;
	expect(storedWith(hurt)).toEqual(["stored"]);
	expect(storedWith({ ...hurt, seal: name("X") })).toEqual([]);
	// One that lost its name as well says nothing, and the other row shows it.
	expect(storedWith({}, { ...hurt, seal: name("X") })).toEqual(["stored"]);
	// One that can be read and is of another sealing says that it never was.
	expect(storedWith({}, { seal: name("X") })).toEqual([]);
});

it("and by the words where somebody went on from them", () => {
	const later: Payload = { ...lunch, row: { id: "e", title: "Dinner" } };
	const on = { v: 2, s: 3, p: lunch, own: name("S"), seal: name("T") } as const;
	// Nothing tells the two apart by then: it is the one that did less.
	expect(storedWith({ ...on, bad: "forked" })).toEqual(["old try"]);
	expect(storedWith({ ...on, p: later })).toEqual([]);
});
