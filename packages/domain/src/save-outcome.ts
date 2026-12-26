/**
 * How a save ended, for every form on the web and the phone. It was saved, or
 * the server refused it and nothing was stored, or nobody can tell: then the
 * row is read before anything else is sent, and `savedState` says what it means.
 * Of what it sent a form remembers only the names of the fields.
 */

import {
	changedFields,
	type Forms,
	isEntered,
	type Merge,
} from "./edit-rebase";

/**
 * Whether nobody can tell how a failed save ended: no answer came, or one that
 * is not the app's own (a gateway's 502, 503 or 504, a 408), or the same save
 * is still being written. The app's server always says why: a problem document
 * on API v1, tRPC's error data on the web.
 */
export function isUnheard(error: unknown): boolean {
	const { code, data } = (error ?? {}) as { code?: unknown; data?: unknown };
	const said = (data ?? {}) as Record<string, unknown>;
	if ([code, said.problem].includes("idempotency_in_progress")) return true;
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

export interface RowRead<R> {
	readonly read: () => Promise<R>;
	/** Gives up the read that is under way, so the next one is a new request. */
	readonly cancel: () => void;
	readonly wait: (ms: number) => Promise<unknown>;
}

/** One read of the row; null when it failed or took too long. */
export async function readInTime<R>(o: RowRead<R>): Promise<{ row: R } | null> {
	const late = o.wait(READ_LIMIT_MS).then(() => "late" as const);
	const answer = await Promise.race([
		o.read().then(
			(row) => ({ row }),
			() => null,
		),
		late,
	]);
	if (answer !== "late") return answer;
	o.cancel();
	return null;
}

/**
 * Reads the row after a save nobody can tell of until `settle` knows what
 * became of it. An old row proves nothing, as the save may still land, so it is
 * read a few times; after that the person may save again, and the row's stamp or
 * its id keeps a late one from landing twice. Answers `old` then, `waiting` when
 * the row cannot be read in time, and null once the form is gone.
 */
export async function readUntilKnown<R>(
	o: RowRead<R> & {
		readonly settle: (row: R) => boolean;
		/** The form is still there. */
		readonly isOpen: () => boolean;
	},
): Promise<"known" | "old" | "waiting" | null> {
	for (const ms of READS_AFTER_MS) {
		if (ms > 0) await o.wait(ms);
		if (!o.isOpen()) return null;
		const answer = await readInTime(o);
		if (!o.isOpen()) return null;
		if (!answer) return "waiting";
		if (o.settle(answer.row)) return "known";
	}
	return "old";
}

/**
 * What the row says that was read after a save nobody can tell of. `saved`: it
 * holds all the person changed (`before`: see `changedFields`). `old`: it is as
 * the form opened with, so not saved, or not yet. `moved`: anything else, and
 * the row goes under the form. `isSameRow`: it has the stamp of the one before.
 */
export function savedState<D, F extends string>(
	merge: Merge<D, F>,
	forms: Forms<D>,
	before: readonly F[],
	isSameRow: boolean,
): "saved" | "old" | "moved" {
	const { fields } = merge;
	const { opened, mine, now } = forms;
	const names = Object.keys(fields) as F[];
	if (isSameRow && !names.some((f) => isEntered(fields[f], opened, now)))
		return "old";
	const isThere = (f: F) =>
		!isEntered(fields[f], now, mine) || fields[f].isOpen?.(mine) === true;
	return changedFields(merge, forms, before).every(isThere) ? "saved" : "moved";
}
