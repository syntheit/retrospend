// The mark of a version that was written over one nobody could read. It says
// which copy it was made from, and which versions some phone may still have
// that are in no copy so far: the gap. Every later version carries it on.
//
//   mended  {from, at, gap?: [after, upTo]}
//
// The rows of a vault with a gap are not all that a phone had confirmed, so no
// receipt is given on them (period.ts). The mark is in the record and not in
// the head: a phone in step has every record, and a head written again from an
// older copy cannot forget one.
import type { Payload } from "./records";

export interface Mended {
	/** The version of the copy it was made from; 0 for none. */
	from: number;
	/** The version it was written as: a higher one is somebody's change on top. */
	at: number;
	gap?: [after: number, upTo: number];
}
/** A copy a phone has: `p` is what version `v` says. */
interface Copy {
	v: number;
	p: Payload | null;
}

const isVersion = (n: unknown): n is number =>
	Number.isSafeInteger(n) && (n as number) >= 0;

export function mendedIn(payload: Payload | null | undefined): Mended | null {
	const { from, at, gap } = (payload?.mended ?? {}) as Record<string, unknown>;
	if (!isVersion(from) || !isVersion(at)) return null;
	const [after, upTo] = Array.isArray(gap) ? gap : [];
	return isVersion(after) && isVersion(upTo) && after < upTo
		? { from, at, gap: [after, upTo] }
		: { from, at };
}
export const gapIn = (payload: Payload | null | undefined) =>
	mendedIn(payload)?.gap;

/** The version a copy is really of: one that was put back is as old as the copy it came from. */
export function originOf({ v, p }: Copy): number {
	const mended = mendedIn(p);
	return mended?.at === v ? mended.from : v;
}

/** What is still unknown once this copy is in, when some phone may have had versions up to `newest`. */
export function gapAfter(copy: Copy, newest: number): Mended["gap"] {
	const own = gapIn(copy.p);
	if (copy.v >= newest) return own;
	return [own?.[0] ?? originOf(copy), newest];
}

/** The payload with this gap in its mark, or with none. */
export function withGap(payload: Payload, gap: Mended["gap"]): Payload {
	const { from = 0, at = 0 } = mendedIn(payload) ?? {};
	return { ...payload, mended: { from, at, ...(gap ? { gap } : {}) } };
}

/**
 * What a phone's own copy is to a version that was written without knowing it:
 * `newer` than all there is in it, so it goes on top; or `covered`, by a change
 * somebody made since. Null: that version knew of it.
 */
export function standing(
	copy: Copy,
	version: number,
	payload: Payload,
): "newer" | "covered" | null {
	const mended = mendedIn(payload);
	const origin = originOf(copy);
	if (!copy.p || !mended?.gap) return null;
	const [after, upTo] = mended.gap;
	if (origin <= after || origin > upTo || origin === mended.from) return null;
	return mended.at === version && origin > mended.from ? "newer" : "covered";
}
