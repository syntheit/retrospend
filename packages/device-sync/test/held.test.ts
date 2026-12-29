/** Whether anybody can say what an account held before its entries, by how its record waits. */
import { expect, it } from "vitest";
import { type Held, isInDoubt } from "../src/held";
import type { Payload } from "../src/records";

const jar: Payload = { table: "AssetAccount", row: { id: "jar" } };
const at = (more: Partial<Held>): Held => ({ v: 2, s: 2, p: jar, ...more });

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
