/**
 * The version guard of an envelope edit (M7 tranche 2, Revision 3 item 3): an
 * edit that names the version it read is refused, writing nothing, when the
 * envelope has another now. The version itself moves in the database (trigger
 * envelope_version_moves over ENVELOPE_VERSION_COLUMNS, and a rename's SQL
 * increment at each name writer), so this file only reads it.
 */
import { EnvelopeError } from "@retrospend/domain/envelope/errors";
import { lockRows } from "~/server/db.sql";
import type { Prisma } from "~prisma";
import { assertNewChange } from "./envelope-change";

type Tx = Prisma.TransactionClient;

/**
 * Takes the envelope's row lock and compares its version with `expected`; an
 * absent `expected` checks nothing (an online caller). The lock holds to the
 * end of the transaction, so a delete of the envelope's group or recurring
 * expense (a foreign key that clears a column and moves the version, and takes
 * no book lock) waits for this edit instead of slipping between the check and
 * the write. Another version is ENVELOPE_CHANGED (409). A row that is gone or
 * not the caller's (RLS) is NOT_FOUND (404): there is nothing to read again.
 */
export async function assertEnvelopeVersion(
	tx: Tx,
	envelopeId: string,
	expected: number | undefined,
) {
	if (expected === undefined) return;
	const rows = await lockRows(tx, "Envelope", { by: "id", in: [envelopeId] }, [
		"version",
	]);
	if (!rows[0]) throw new EnvelopeError("NOT_FOUND", "no such envelope");
	if (rows[0].version !== expected)
		throw new EnvelopeError(
			"ENVELOPE_CHANGED",
			"this envelope changed since you read it",
		);
}

/**
 * The first check of an edit that names the version it read, before any check
 * that reads state another writer can change (archived, a Wealth link, a group,
 * a template or debt): when the envelope moved since the read, every one of
 * those answers is about a state the caller never saw, and a stale write must
 * be the 409 that makes it read again, not a 400 or 404 it would park as
 * permanent. A change id already used still answers first (a retry of an edit
 * that landed is ID_REUSED, not "changed"). A missing envelope is left to the
 * caller's own not-found. Nothing happens without `expected`.
 */
export async function guardVersion(
	tx: Tx,
	p: {
		envelopeId: string;
		changeId: string;
		expected: number | undefined;
		exists: boolean;
	},
) {
	if (p.expected === undefined || !p.exists) return;
	await assertNewChange(tx, p.changeId);
	await assertEnvelopeVersion(tx, p.envelopeId, p.expected);
}

/** The envelope's version now; null when it is gone. */
export async function versionOf(tx: Tx, envelopeId: string) {
	const row = await tx.envelope.findUnique({
		where: { id: envelopeId },
		select: { version: true },
	});
	return row?.version ?? null;
}
