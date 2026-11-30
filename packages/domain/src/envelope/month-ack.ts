/**
 * "Done" on a closed month's summary: the one rule of the acknowledgement, the
 * server's (summary.service.ts acknowledgeMonth) and a device's sealed ack
 * record alike. Pure: the caller passes the stored ack, the close and the
 * instant.
 *
 * - An ack never lowers the stored revision: the kept revision is the larger of
 *   the one asked for and the one stored, so a stale "Done" for revision 1
 *   against an ack of revision 2 leaves 2. Its time still moves to now.
 * - An ack above the close's revision is refused: that revision does not exist
 *   yet.
 * - A month needs a "Done" while the acknowledged revision is below the close's
 *   (the revision item waits again after a revision); an ack at or above it
 *   clears it.
 */

/** What an acknowledgement keeps. */
export interface AckState {
	/** The revision of the close that was read. */
	ackRevision: number;
	/** ISO instant of the latest "Done" tap, even a stale one. */
	acknowledgedAt: string;
}

/** The ack asked for a revision the close does not have. */
export class AckAboveRevision extends Error {
	override readonly name = "AckAboveRevision";
	constructor() {
		super("that revision does not exist yet");
	}
}

const isRevision = (n: unknown): n is number =>
	typeof n === "number" && Number.isSafeInteger(n) && n >= 1;

/**
 * The ack after a "Done" for `revision` at `now`. Throws `AckAboveRevision`
 * when the close has not reached `revision`, and `RangeError` for a revision
 * that is not a positive safe integer (the close's or the one asked for).
 */
export function mergeAck(
	stored: AckState | null,
	asked: { revision: number },
	close: { revision: number },
	now: string,
): AckState {
	if (!isRevision(asked.revision) || !isRevision(close.revision))
		throw new RangeError("a revision is a positive integer");
	if (asked.revision > close.revision) throw new AckAboveRevision();
	return {
		ackRevision: Math.max(asked.revision, stored?.ackRevision ?? 0),
		acknowledgedAt: now,
	};
}

/** Whether the month still waits for a "Done": nothing acknowledged yet, or only an earlier revision. */
export const needsAck = (
	ack: Pick<AckState, "ackRevision"> | null | undefined,
	close: { revision: number },
): boolean => (ack?.ackRevision ?? 0) < close.revision;
