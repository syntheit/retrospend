/**
 * The version guard of an envelope edit (M7 tranche 2, Revision 3 item 3): an
 * edit that names the version it read is refused, writing nothing, when the
 * envelope has another now. The version itself moves in the database (trigger
 * envelope_version_moves over ENVELOPE_VERSION_COLUMNS, and a rename's SQL
 * increment at each name writer), so this file only reads it.
 */
import { EnvelopeError } from "@retrospend/domain/envelope/errors";
import type { Prisma } from "~prisma";

type Tx = Prisma.TransactionClient;

/**
 * Takes the envelope's row lock and compares its version with `expected`; an
 * absent `expected` checks nothing (an online caller). The lock holds to the
 * end of the transaction, so a delete of the envelope's group or recurring
 * expense (a foreign key that clears a column and moves the version) waits
 * for this edit instead of slipping between the check and the write. A row
 * that is gone or not the caller's (RLS) is the same refusal as another
 * version: the caller reads it again and decides.
 */
export async function assertEnvelopeVersion(
	tx: Tx,
	envelopeId: string,
	expected: number | undefined,
) {
	if (expected === undefined) return;
	const rows = await tx.$queryRaw<{ version: number }[]>`
		SELECT "version" FROM "envelope" WHERE "id" = ${envelopeId} FOR UPDATE`;
	if (rows[0]?.version !== expected)
		throw new EnvelopeError(
			"ENVELOPE_CHANGED",
			"this envelope changed since you read it",
		);
}

/** The envelope's version now; null when it is gone. */
export async function versionOf(tx: Tx, envelopeId: string) {
	const row = await tx.envelope.findUnique({
		where: { id: envelopeId },
		select: { version: true },
	});
	return row?.version ?? null;
}
