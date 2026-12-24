/**
 * What of a split row is the person's own and goes with them when the row is
 * written again: the category of their share, where it came from, and the id
 * their phone's sealed link names. Every rewrite of split rows asks here.
 */
import type { SplitParticipant } from "~prisma";
import { type ParticipantRef, sameParticipant } from "./types";

export type KeptShare = Pick<
	SplitParticipant,
	| "participantType"
	| "participantId"
	| "id"
	| "categoryId"
	| "categorySource"
>;

/** The columns `person`'s new row takes from their old one; none for a newcomer. */
export function keptShare(
	previous: readonly KeptShare[],
	person: ParticipantRef,
) {
	const was = previous.find((sp) => sameParticipant(sp, person));
	return (
		was && {
			id: was.id,
			categoryId: was.categoryId,
			categorySource: was.categorySource,
		}
	);
}
