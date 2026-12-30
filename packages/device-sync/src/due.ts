// Which of the writes that wait on a record may go now, by what can be said of
// the vault (docs/roadmap/plan-content-binding.md, 6.6). What may not go waits,
// and holds up nothing else.
//
//                                  proven   all_there       some_missing   headless
//   a change of the person         goes     goes            goes           waits
//   "It's right"                   goes     said before     said before    with the head
//   a rewrite by itself            goes     waits           waits          with the head
//   a copy that goes back          goes     waits for a tap waits          with the head
//   the same after a tap, or
//   a record that is given up      goes     goes, marked    waits          with the head
//   a change of a record whose
//   copy waits                     -        refused         refused        waits
//   a leg that is not where its
//   entry is (core.ts, `mendLegs`) goes     waits           waits          waits
//
// The person's word on a row needs no whole vault: it is a new version of a row
// this phone holds as the server gave it. Letting go of a record needs every
// record to be there, so that a tap can't hide one that is held back.
import type { Held } from "./held";

/**
 * - `headless`: the head can't be read, or is another one than this phone may take.
 * - `proven`: the records are the ones the head speaks of.
 * - `all_there`: they are not proven, but each is there at the version it counts.
 * - `some_missing`: not even that.
 */
export type VaultState = "headless" | "proven" | "all_there" | "some_missing";

/** Whether the next upload may write the record again. A head that can't be read goes back first, or with it: nothing leaves without one. */
export function isDue(
	{ fix, asked }: Pick<Held, "fix" | "asked">,
	state: VaultState,
): boolean {
	if (!fix) return false;
	if (state === "headless" || state === "proven") return true;
	return asked === true && (fix === "rewrite" || state === "all_there");
}

/** Whether this phone's copy of a record waits to go over what nobody could read, for longer than the next upload. A change on top of it would say that the copy is what the server has. */
export const isHeldUp = (
	held: Held | undefined,
	state: () => VaultState,
): boolean =>
	(held?.fix === "put_back" || held?.fix === "give_up") &&
	!isDue(held, state());
