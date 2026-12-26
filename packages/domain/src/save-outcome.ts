/**
 * How a save ended, for every form on the web and the phone. It was saved, or
 * the server refused it and nothing was stored, or nobody can tell: then the
 * row is read before anything else is sent, and `settleSave` says what it means.
 * Of what it sent a form remembers only the names of the fields.
 */

import {
	type Forms,
	isEntered,
	layOver,
	type Merge,
	type Rebased,
	savesDifferently,
} from "./edit-rebase";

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

/** Nobody can tell whether the save went through: its row is being read, or cannot be read yet. */
export type Unsure = "checking" | "waiting" | null;

/** How long one read may take, as a save may. */
const READ_LIMIT_MS = 10_000;
/** The waits before each read: a save that is still on its way lands in between. */
const READS_AFTER_MS = [0, 2_000, 5_000] as const;

/**
 * Reads the row after a save nobody can tell of until `settle` knows what
 * became of it. An old row proves nothing, as the save may still land, so it is
 * read a few times; after that the person may save again, and the row's stamp or
 * its id keeps a late one from landing twice. Answers `old` then, `waiting` when
 * the row cannot be read in time, and null once the form is gone. `once`: for a
 * save that was refused.
 */
export async function readUntilKnown<R>(o: {
	readonly read: () => Promise<R>;
	readonly settle: (row: R) => boolean;
	/** The form is still there. */
	readonly isOpen: () => boolean;
	readonly wait: (ms: number) => Promise<unknown>;
	readonly once?: boolean;
}): Promise<"known" | "old" | "waiting" | null> {
	for (const ms of o.once ? [0] : READS_AFTER_MS) {
		if (ms > 0) await o.wait(ms);
		if (!o.isOpen()) return null;
		const answer = await Promise.race([
			o.read().then(
				(row) => ({ row }),
				() => null,
			),
			o.wait(READ_LIMIT_MS).then(() => null),
		]);
		if (!answer) return "waiting";
		if (!o.isOpen()) return null;
		if (o.settle(answer.row)) return "known";
	}
	return "old";
}

export type Settled<D, F extends string> =
	/** The row holds all the person changed. */
	| { readonly kind: "saved" }
	/** The row is as the form opened with: not saved, or not yet. */
	| { readonly kind: "old" }
	/** Anything else: the row is the new base of the form. */
	| ({ readonly kind: "moved" } & Rebased<D, F>);

/**
 * The names of the fields a form sends as the person's: those that differ from
 * the row it is made on, and those that did at an earlier press of Save on it
 * (`before`). A value typed back since is still a change of what was sent.
 */
export const changedFields = <D, F extends string>(
	{ fields }: Merge<D, F>,
	{ opened, mine }: Pick<Forms<D>, "opened" | "mine">,
	before: readonly F[],
): F[] =>
	(Object.keys(fields) as F[]).filter(
		(f) => before.includes(f) || isEntered(fields[f], opened, mine),
	);

/**
 * What the row says that was read after a save nobody can tell of. A field the
 * person changed stays as it is on the screen, and is named where the row has
 * something else; every other one follows the row. `changed`: the names from
 * earlier presses of Save. `isSameRow`: the row has the stamp the form was
 * opened with.
 */
export function settleSave<D extends object, F extends string>(
	merge: Merge<D, F>,
	forms: Forms<D>,
	{
		changed,
		isSameRow,
	}: { readonly changed: readonly F[]; readonly isSameRow: boolean },
): Settled<D, F> {
	const { fields } = merge;
	const { opened, mine, now } = forms;
	const names = Object.keys(fields) as F[];
	if (isSameRow && !names.some((f) => isEntered(fields[f], opened, now)))
		return { kind: "old" };
	const other = changedFields(merge, forms, changed).filter(
		(f) => isEntered(fields[f], now, mine) && !fields[f].isOpen?.(mine),
	);
	if (other.length === 0) return { kind: "saved" };
	const laid = layOver(merge, { opened: now, mine, now }, other);
	return {
		kind: "moved",
		...laid,
		both: laid.kept.filter((f) => savesDifferently(fields[f], mine, now)),
	};
}
