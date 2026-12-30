// The mark of a version that was written over one nobody could read. It says
// which copy it was made from, and which versions some phone may still have
// that are in no copy so far: the gap. Every later version carries it on.
//
//   mended  {from, at, gap?: [after, upTo], over?}
//
// `over` names the newest sealing in the gap (records.ts, `sealOf`): what nobody
// could read, or what a copy went on top of. The numbers of a gap are the server's
// word, as a damaged record vouches for none. So where the name is there, only a
// phone that has that very sealing closes the gap, whatever the numbers say; and it
// is written only when the head counts it (core.ts, `vouchedNames`), never because
// the server gave it. A gap that is carried on keeps the name it has. Without a
// name the numbers are all there is. The gap of a head never has one: nothing
// counts a head.
//
// The rows of a vault with a gap are not all that a phone had confirmed, so no
// receipt is given on them (period.ts). The mark is in the record and not in
// the head: a phone in step has every record, and a head written again from an
// older copy cannot forget one.
import type { Payload } from "./records";

/** The versions some phone may have that are in no copy so far, and the newest of them by its name. */
export interface Gap {
	gap: [after: number, upTo: number];
	over?: string;
}
interface Mended extends Partial<Gap> {
	/** The version of the copy it was made from; 0 for none. */
	from: number;
	/** The version it was written as: a higher one is somebody's change on top. */
	at: number;
}
/** A copy a phone has: `p` is what version `v` says, and `name` the sealing it is from. */
interface Copy {
	v: number;
	p: Payload | null;
	name: string;
}
/** What a copy did not know when it was written over it: up to which version, and the newest sealing by its name where that is certain. */
export interface Missed {
	upTo: number;
	over?: string;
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
/** The gap a version leaves open. */
export function gapIn(payload: Payload | null | undefined): Gap | undefined {
	const { gap, over } = mendedIn(payload) ?? {};
	return gap && { gap, ...(over !== undefined && { over }) };
}
/** What whoever wrote this version may not have known. */
export function missedIn(
	payload: Payload | null | undefined,
): Missed | undefined {
	const { gap, over } = gapIn(payload) ?? {};
	return gap && { upTo: gap[1], ...(over !== undefined && { over }) };
}
export const sameGap = (a: Gap | undefined, b: Gap | undefined) =>
	String(a?.gap) === String(b?.gap) && a?.over === b?.over;

/** The version a copy is really of: one that was put back is as old as the copy it came from. */
export function originOf({ v, p }: Pick<Copy, "v" | "p">): number {
	const mended = mendedIn(p);
	return mended?.at === v ? mended.from : v;
}

/** Whether this copy has all that was missed. */
export const hasMissed = (
	{ v, name }: Pick<Copy, "v" | "name">,
	{ upTo, over }: Missed,
): boolean => (over === undefined ? v >= upTo : name === over);

/** What is still unknown once this copy is in: its own gap, or one up to what it missed. */
export function gapAfter(copy: Copy, missed: Missed): Gap | undefined {
	const own = gapIn(copy.p);
	if (hasMissed(copy, missed)) return own;
	const after = own?.gap[0] ?? originOf(copy);
	const { upTo, over } = missed;
	// A name says that something is missing also where the numbers do not.
	return {
		gap: [after, Math.max(upTo, after + 1)],
		...(isName(over) && { over }),
	};
}

/** The payload with this gap in its mark, or with none. */
export function withGap(payload: Payload, gap: Gap | undefined): Payload {
	const { from = 0, at = 0 } = mendedIn(payload) ?? {};
	return { ...payload, mended: { from, at, ...gap } };
}

/**
 * What a phone's own copy is to a version that was written without knowing it:
 * `newer` than all there is in it, so it goes on top; or `covered`, by a change
 * somebody made since, or by a newer copy. Null: that version knew of it.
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
	const { from, at, over } = mended;
	const isNamed = origin > 0 && over !== undefined && over === copy.name;
	const isBetween = origin > after && origin <= upTo && origin !== from;
	if (!isNamed && !isBetween) return null;
	return at === version && origin > from ? "newer" : "covered";
}
