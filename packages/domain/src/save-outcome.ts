/**
 * How a save ended, for every form on the web and the phone. It was saved, or
 * the server refused it and nothing was stored, or nobody can tell: then the
 * row is read again before anything else is sent, and `settleSave` says what
 * it means. A form remembers nothing of what it sent.
 */

import { type Rebased, rebaseEdit, savesDifferently } from "./edit-rebase";

/**
 * Whether nobody can tell how a failed save ended: no answer came, or one that
 * is not the app's own (a gateway's 502, 503 or 504, a 408), or the same save
 * is still being written. The app's server always says why: a problem document
 * on API v1, tRPC's error data on the web.
 */
export function isUnheard(error: unknown): boolean {
	const { code, data } = (error ?? {}) as { code?: unknown; data?: unknown };
	if (code === "idempotency_in_progress") return true;
	const said = (data ?? {}) as Record<string, unknown>;
	return !(
		typeof said.code === "string" &&
		(typeof said.status === "number" || typeof said.httpStatus === "number")
	);
}

export type Settled<D, F extends string> =
	/** The row holds what is on the screen. */
	| { readonly kind: "saved" }
	/** The row is as the form opened with. */
	| { readonly kind: "unsaved" }
	/** Anything else: the row is the new base of the form. */
	| ({ readonly kind: "moved" } & Rebased<D, F>);

/**
 * What the row says that was read after a save nobody can tell of. The whole
 * screen is compared, not only what differs from the opened row: an amount
 * typed back to the old one after it was sent is not saved.
 */
export function settleSave<D extends object, F extends string>(
	input: Parameters<typeof rebaseEdit<D, F>>[0] & {
		/** The row has the stamp the form was opened with. */
		readonly isSameRow: boolean;
	},
): Settled<D, F> {
	const { fields, opened, mine, now, isSameRow } = input;
	const names = Object.keys(fields) as F[];
	const isAt = (draft: D, f: F) => !savesDifferently(fields[f], draft, now);
	if (isSameRow && names.every((f) => isAt(opened, f)))
		return { kind: "unsaved" };
	if (names.every((f) => isAt(mine, f) || fields[f].isOpen?.(mine)))
		return { kind: "saved" };
	return { kind: "moved", ...rebaseEdit(input) };
}
