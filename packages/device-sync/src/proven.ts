// May this phone conclude anything from what the server gave? The one place that
// says so. A row that opens was sealed by one of the person's phones, so it can be
// shown, held against what this phone has, and listed. But which rows there are,
// and which of them belong together, only a head says whose sums they add up to.
//
// So whatever outlives the look asks for a proof, in its arguments: what is
// remembered or passed on as known, a choice, a change or a refusal that goes as
// settled, and a receipt. Without one it stays as it was, and is asked for again at
// the next pull that is taken in: nothing has to be made up for. What may be
// concluded without a proof, and why, is in the comment of each such place.
//
// Nothing in the type ties a proof to the records it was made of: it is of what
// was there at that moment. So it is used in the very step that made it, under the
// lease, and never kept, or handed on over a wait for the server.
import type { Counting, createChecksum } from "./checksum";
import { unprovenIn } from "./checksum";
import type { Held } from "./held";

declare const looked: unique symbol;
/** The records are the ones their head speaks of (checksum.ts, `proves`). Only `provenBy` makes one. */
export interface Proven {
	readonly [looked]: true;
	/** Somebody made the sums anew from what one phone was given (mend.ts, `markOf`): what is there is there, and what an upload brought may lack. */
	readonly isMarked: boolean;
}
/** And every upload the head counts is in them. */
export interface Vouched extends Proven {
	readonly isMarked: false;
}
/**
 * What a pull is worth. `wrong`: the records are not the ones the server's head
 * speaks of. `unknown`: its head could not be opened, and the one this phone opened
 * last proves nothing of them.
 */
export type Verdict = Proven | "wrong" | "unknown";

export function provenBy(
	{ proves }: Pick<ReturnType<typeof createChecksum>, "proves">,
	counting: Counting,
	records: ReadonlyMap<string, Held>,
): Proven | null {
	if (!proves(counting, records)) return null;
	const isMarked = unprovenIn(counting.payload) !== undefined;
	return { isMarked } as Proven;
}
export const proofIn = (verdict: Verdict): Proven | null =>
	typeof verdict === "object" ? verdict : null;
export const vouchedIn = (proof: Proven | null): Vouched | null =>
	proof && !proof.isMarked ? (proof as Vouched) : null;
