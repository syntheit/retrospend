/**
 * The queue lane of an envelope's edits: every set-target, rename and regroup
 * of one envelope is queued under one `targetId`, so the edits send in order,
 * each on the version the one before named, and a parked one holds the later
 * ones (M7 tranche 2, Revision 2 item 4). The one owner of the name: the device
 * engine reads a lane to find what an edit waits for, and the phone's outbox
 * reads it to know which row an acked entry's version belongs to.
 */
const LANE = "envelope:";

/** The `targetId` of every edit of one envelope. */
export const envelopeLane = (envelopeId: string): string =>
	`${LANE}${envelopeId}`;

/** The envelope a lane (`targetId`) names, or null for any other target. */
export const envelopeLaneOf = (targetId: string): string | null =>
	targetId.startsWith(LANE) ? targetId.slice(LANE.length) : null;
