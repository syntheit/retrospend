/** Which writes go in which state of the vault: the table of src/due.ts, cell by cell. */
import { expect, it } from "vitest";
import { isDue, isHeldUp, type VaultState } from "../src/due";
import type { Held } from "../src/held";
import { NO_SEALING } from "../src/sealing";

const STATES: readonly VaultState[] = [
	"proven",
	"all_there",
	"some_missing",
	"headless",
];
type Write = Pick<Held, "fix" | "asked">;
const goes = (write: Write) => STATES.map((state) => isDue(write, state));

it.each<[what: string, write: Write, inEach: boolean[]]>([
	["nothing", {}, [false, false, false, false]],
	[
		"the person's word on a row",
		{ fix: "rewrite", asked: true },
		[true, true, true, true],
	],
	["a rewrite by itself", { fix: "rewrite" }, [true, false, false, true]],
	["a copy by itself", { fix: "put_back" }, [true, false, false, true]],
	[
		"a copy after a tap",
		{ fix: "put_back", asked: true },
		[true, true, false, true],
	],
	[
		"a record that is given up",
		{ fix: "give_up", asked: true },
		[true, true, false, true],
	],
])("%s", (_, write, inEach) => {
	expect(goes(write)).toEqual(inEach);
});

it("a change is refused on a record whose copy waits, and on no other", () => {
	const held = (write: Write): Held => ({
		...{ v: 1, s: 1, p: null, seal: NO_SEALING, own: null },
		...write,
	});
	const waits = (write: Write) =>
		STATES.map((state) => isHeldUp(held(write), () => state));
	expect(waits({ fix: "put_back" })).toEqual([false, true, true, false]);
	expect(waits({ fix: "give_up", asked: true })).toEqual([
		false,
		false,
		true,
		false,
	]);
	expect(waits({ fix: "rewrite" })).toEqual([false, false, false, false]);
	expect(waits({})).toEqual([false, false, false, false]);
	expect(isHeldUp(undefined, () => "some_missing")).toBe(false);
});
