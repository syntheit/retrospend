import type { ParticipantType, Prisma } from "~prisma";

export interface ParticipantRef {
	participantType: ParticipantType;
	participantId: string;
}

/**
 * The order an answer lists the people of a split in: as they were put on it.
 * Rows made together share their time, and their ids are made in order.
 */
export const SHARE_ORDER = [
	{ createdAt: "asc" },
	{ id: "asc" },
] satisfies Prisma.SplitParticipantOrderByWithRelationInput[];

export function sameParticipant(a: ParticipantRef, b: ParticipantRef): boolean {
	return (
		a.participantType === b.participantType &&
		a.participantId === b.participantId
	);
}
