// The mark of a version that was written over one nobody could read. It says
// which copy it was made from, and which versions some phone may still have
// that are in no copy so far: the gap. Every later version carries it on.
//
//   mended  {from, at, gap?: [after, upTo], over?}
//
// `over` names the sealing nobody could read (records.ts, `sealOf`). The number
// it was given under may be damaged as well, and a gap up to a number no phone
// has would never close: whoever has that very sealing knows that nothing more
// is missing. It goes with the gap.
//
// The rows of a vault with a gap are not all that a phone had confirmed, so no
// receipt is given on them (period.ts). The mark is in the record and not in
// the head: a phone in step has every record, and a head written again from an
// older copy cannot forget one.
import type { Payload } from "./records";

interface Mended {
	/** The version of the copy it was made from; 0 for none. */
	from: number;
	/** The version it was written as: a higher one is somebody's change on top. */
	at: number;
	gap?: [after: number, upTo: number];
	/** The sealing it went over; none when that had no name. */
	over?: string;
}
/** A copy a phone has: `p` is what version `v` says. */
interface Copy {
	v: number;
	p: Payload | null;
}

const isVersion = (n: unknown): n is number =>
	Number.isSafeInteger(n) && (n as number) >= 0;

/** 24 bytes as base64url. */
const isName = (text: unknown): text is string =>
	typeof text === "string" && /^[A-Za-z0-9_-]{32}$/.test(text);

export function mendedIn(payload: Payload | null | undefined): Mended | null {
	const { from, at, gap, over } = (payload?.mended ?? {}) as Record<
		string,
		unknown
	>;
	if (!isVersion(from) || !isVersion(at)) return null;
	const [after, upTo] = Array.isArray(gap) ? gap : [];
	return isVersion(after) && isVersion(upTo) && after < upTo
		? { from, at, gap: [after, upTo], ...(isName(over) && { over }) }
		: { from, at };
}
export const gapIn = (payload: Payload | null | undefined) =>
	mendedIn(payload)?.gap;

/** The sealing its gap is about. */
export const overIn = (payload: Payload | null | undefined) =>
	mendedIn(payload)?.over;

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

/** The payload with this gap in its mark, or with none. `over`: the sealing it went over, when that is another one than the payload says. */
export function withGap(
	payload: Payload,
	gap: Mended["gap"],
	over = overIn(payload),
): Payload {
	const { from = 0, at = 0 } = mendedIn(payload) ?? {};
	const about: Payload = gap ? { gap, ...(isName(over) && { over }) } : {};
	return { ...payload, mended: { from, at, ...about } };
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
