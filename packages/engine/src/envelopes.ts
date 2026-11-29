/**
 * Envelopes as a device write sees them: the book's envelopes and groups to
 * read, the rows an edit may replace, and the templates and accounts a target
 * can follow. A pull is the only thing that creates or deletes an envelope; a
 * device edit replaces one (envelope-edit-local.ts).
 */
import { tableReads, tableWrites } from "./crud";
import type { Reader, TableRows, Writer } from "./port";

export type EnvelopeRowStored = TableRows["envelopes"];

export function envelopeReads(r: Reader) {
	return {
		...tableReads(r, "envelopes"),
		/** The groups of the book that are not archived: the ones an envelope can move to. */
		groups: (bookId: string) =>
			r
				.list("envelopeGroups")
				.filter((g) => g.bookId === bookId && g.archivedAt === null),
	};
}

export function envelopeRepo(w: Writer) {
	const envelopes = tableWrites(w, "envelopes");
	return {
		...envelopeReads(w),
		/** Replaces an envelope that exists; a missing one throws NotFoundError. */
		update: (row: EnvelopeRowStored) => envelopes.replace(row),
	};
}
