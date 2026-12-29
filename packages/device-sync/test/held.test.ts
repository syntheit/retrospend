/** Whether anybody can say what an account held before its entries, by how its record waits. */
import { expect, it } from "vitest";
import { type Held, isInDoubt, openHeld, take } from "../src/held";
import { rowsHeld } from "../src/holding";
import { memoryStore } from "../src/memory";
import type { Payload, WireRecordDto } from "../src/records";
import { NO_SEALING } from "../src/sealing";
import { p } from "./world";

const jar: Payload = { table: "AssetAccount", row: { id: "jar" } };
const at = (more: Partial<Held>): Held => ({
	v: 2,
	s: 2,
	seal: NO_SEALING,
	own: null,
	p: jar,
	...more,
});

it("an account is in doubt when it was asked about, or while its record waits and this copy is not of that very version", () => {
	const theirs: Payload = { ...jar, row: { id: "jar", balance: "1" } };
	const cases: [what: string, held: Held, isIn: boolean][] = [
		["as the server has it", at({}), false],
		["asked about", at({ p: { ...jar, check: true } }), true],
		["damaged, and this is the copy of it", at({ bad: "altered" }), false],
		["its key gone, the same", at({ bad: "unreadable" }), false],
		["its number damaged too", at({ s: 3, counted: 2, bad: "altered" }), false],
		["damaged after a later change", at({ s: 3, bad: "altered" }), true],
		["the head counts a later one", at({ counted: 3, bad: "altered" }), true],
		["damaged in a restored vault", at({ v: 0, s: 1, bad: "altered" }), true],
		["the same under number 0", at({ v: 0, s: 0, bad: "altered" }), true],
		[
			"opened, and not what this phone sent",
			at({ bad: "altered", theirs }),
			true,
		],
		["older there", at({ s: 1, bad: "older", theirs }), true],
		["another one there", at({ bad: "forked", theirs }), true],
		["not there", at({ s: 0, bad: "missing" }), true],
		["deleted", at({ p: { ...jar, row: null }, bad: "altered", v: 1 }), false],
		["no copy", at({ p: null, v: 0, bad: "altered" }), false],
		[
			"no account",
			at({ p: { table: "Expense", row: {} }, v: 1, bad: "altered" }),
			false,
		],
	];
	for (const [what, held, isIn] of cases)
		expect(isInDoubt(held), what).toBe(isIn);
});

it("a record the feed gives twice in one pull, as it was written between two pages, is replaced once: by the last one, from what this phone had", async () => {
	const store = memoryStore();
	const held = await openHeld({
		entries: store.entries,
		commit: (entries) => store.commit(entries, 1),
	});
	const says = (title: string): Payload => ({
		table: "Expense",
		row: { id: "e", title },
	});
	const wire = (version: number) =>
		({ id: "e", version, ciphertext: null }) as WireRecordDto;
	const pull = (...wires: [WireRecordDto, string][]) =>
		held.merge(
			p,
			wires.map(([one]) => one),
			(one) => {
				const title = wires.find(([it]) => it === one)?.[1] ?? "";
				return { payload: says(title), seen: [] };
			},
			null,
			{ id: "head", mark: 0 },
		);
	await held.commit(pull([wire(1), "mine"]).changed);
	const { changed, replaced } = pull(
		[wire(2), "in between"],
		[wire(3), "theirs"],
	);
	expect(changed.get("e")).toMatchObject({ v: 3, p: says("theirs") });
	expect(replaced.get("e")).toEqual(says("mine"));
});

it("a leg that waits for its entry is held as it was: with its version, its row and the sealing that is from", () => {
	const leg: Payload = { table: "AccountLeg", row: { id: "leg" } };
	const [now, before] = ["B", "A"].map((x) => ({ name: x, seen: [`1:${x}`] }));
	const deleted = { table: "AccountLeg", id: "leg", deleted: true };
	const held = at({
		...{ v: 3, s: 3, p: deleted, seal: now },
		had: { v: 2, p: leg, own: before as never },
	});
	const [one] = rowsHeld({ records: new Map([["x", held]]) }).values();
	expect(one).toMatchObject({ v: 2, p: leg, own: before, seal: now });
});

it("a later app's note alone is no other content: the server's is taken in, also under what is still to be written", () => {
	const row: Payload = {
		table: "Expense",
		row: { id: "e" },
		about: { by: "X" },
	};
	const now: Payload = { ...row, about: { by: "Y" } };
	const given = { payload: now, seen: ["1:AAAAAAAA"] };
	const by = { name: "N", isHead: false };
	const taken = take(p, at({ p: row }), 2, given, by);
	expect(taken).toEqual({
		...{ v: 2, s: 2, own: null, p: now },
		seal: { name: "N", seen: ["1:AAAAAAAA"] },
	});
	const word: Payload = { ...row, check: true };
	const waits = at({ p: word, theirs: row, fix: "rewrite", asked: true });
	expect(take(p, waits, 2, given, by)).toMatchObject({
		...{ fix: "rewrite", asked: true, theirs: now },
		p: { check: true, about: { by: "Y" } },
	});
	// Another content is another one, whatever its note.
	const other = { payload: { ...now, row: { id: "e", title: "x" } }, seen: [] };
	expect(take(p, at({ p: row }), 2, other, by)).toMatchObject({
		...{ bad: "forked", p: row, theirs: other.payload },
	});
});
