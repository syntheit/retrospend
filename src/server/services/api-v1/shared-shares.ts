import type { MoneyMutation } from "~/server/services/preview/types";
import { SHARE_ORDER } from "~/server/services/shared-expenses/types";

type Kind = "user" | "guest" | "shadow";

/** One person's share of a split expense on each side of a write. */
export interface ShareChange {
	readonly participantType: Kind;
	readonly participantId: string;
	/** Null when they were not on it before. */
	readonly before: { amount: string; currency: string } | null;
	/** Null when they are not on it after. */
	readonly after: { amount: string; currency: string } | null;
}

/** What the dry run adds to a write's value. */
interface Shares {
	shares: readonly ShareChange[];
	/** When the expense was last changed before this write; null when there was none. */
	changedAt: Date | null;
}

/**
 * A split-expense write that also reports what each person owes before and
 * after it, and since when it stood, read in its own transaction. A preview rolls it back, so the
 * shares are the dry run's: what Save would leave.
 */
export function withShares<I extends { id: string }, V>(
	mutation: MoneyMutation<I, V>,
): MoneyMutation<I, V & Shares> {
	return {
		...mutation,
		run: async (tx, input, actor) => {
			const read = async () => {
				const row = await tx.sharedTransaction.findUnique({
					where: { id: input.id },
					select: {
						currency: true,
						updatedAt: true,
						splitParticipants: {
							orderBy: SHARE_ORDER,
							select: {
								participantType: true,
								participantId: true,
								shareAmount: true,
							},
						},
					},
				});
				const shares = new Map(
					(row?.splitParticipants ?? []).map((p) => [
						`${p.participantType}:${p.participantId}`,
						{
							participantType: p.participantType as Kind,
							participantId: p.participantId,
							share: {
								amount: p.shareAmount.toString(),
								currency: row?.currency ?? "",
							},
						},
					]),
				);
				return { shares, changedAt: row?.updatedAt ?? null };
			};
			const { shares: before, changedAt } = await read();
			const done = await mutation.run(tx, input, actor);
			const { shares: after } = await read();
			const keys = [...new Set([...before.keys(), ...after.keys()])];
			const shares = keys.map((key): ShareChange => {
				const was = before.get(key);
				const now = after.get(key);
				const who = (now ?? was) as NonNullable<typeof was>;
				return {
					participantType: who.participantType,
					participantId: who.participantId,
					before: was?.share ?? null,
					after: now?.share ?? null,
				};
			});
			return { value: { ...done.value, shares, changedAt }, undo: done.undo };
		},
	};
}
