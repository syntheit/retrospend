/**
 * The one place that gives a split new shares. A share is the row of a person,
 * and the category on it is that person's own, set by them and by turning
 * Advanced protection on and off while somebody else edits the expense. So
 * whoever stays keeps their row, and only what the edit decides is written to
 * it: a row deleted and written anew takes along the category as it was read
 * before, and undoes what its person did meanwhile.
 */
import type { Prisma, SplitParticipant } from "~prisma";
import { withLiveCategories } from "../category/existing";
import { type ParticipantRef, sameParticipant } from "./types";

type Tx = Prisma.TransactionClient;

/** What of a share is the person's own: the row's id, which their phone's sealed link names, and its category. */
export type KeptShare = Pick<
	SplitParticipant,
	"participantType" | "participantId" | "id" | "categoryId" | "categorySource"
>;

/** What an edit decides about a share. Every column is named, so none keeps an old value unseen. */
export interface ShareTerms {
	readonly shareAmount: string;
	readonly sharePercentage: string | null;
	readonly shareUnits: number | null;
	readonly verificationStatus: SplitParticipant["verificationStatus"];
	readonly verifiedAt: Date | null;
	readonly hasUnseenChanges: boolean;
}

const refOf = ({ participantType, participantId }: ParticipantRef) => ({
	participantType,
	participantId,
});

/**
 * Leaves exactly `shares` on the expense. `before` are the rows it had, and
 * those of people an undo brings back: someone who is not on it now gets
 * their old row again, with its category if that still exists.
 */
export async function rewriteShares(
	tx: Tx,
	transactionId: string,
	shares: readonly (ParticipantRef & ShareTerms)[],
	before: readonly KeptShare[],
): Promise<void> {
	await tx.splitParticipant.deleteMany({
		where: { transactionId, NOT: { OR: shares.map(refOf) } },
	});
	// An equal split has one or two amounts, so one statement serves many people.
	const alike = new Map<string, (ParticipantRef & ShareTerms)[]>();
	for (const share of shares) {
		const { participantType: _, participantId: __, ...terms } = share;
		const key = JSON.stringify(terms);
		alike.set(key, [...(alike.get(key) ?? []), share]);
	}
	for (const group of alike.values()) {
		const { participantType, participantId, ...terms } =
			group[0] as ParticipantRef & ShareTerms;
		await tx.splitParticipant.updateMany({
			where: { transactionId, OR: group.map(refOf) },
			data: { ...terms, rejectionReason: null },
		});
	}
	const there = await tx.splitParticipant.findMany({
		where: { transactionId },
		select: { participantType: true, participantId: true },
	});
	// Newcomers, and who took themselves off since the caller read the split.
	const missing = shares.filter(
		(share) => !there.some((t) => sameParticipant(t, share)),
	);
	if (missing.length === 0) return;
	const own = await withLiveCategories(
		tx,
		before.filter((b) => missing.some((m) => sameParticipant(m, b))),
	);
	await tx.splitParticipant.createMany({
		data: missing.map((share) => {
			const was = own.find((o) => sameParticipant(o, share));
			return {
				...(was && {
					id: was.id,
					categoryId: was.categoryId,
					categorySource: was.categorySource,
				}),
				transactionId,
				...share,
			};
		}),
	});
}
