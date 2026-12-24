/**
 * Who may record a payment with whom. Every function takes the open
 * transaction, so a preview reads exactly what the write would (mutation files
 * may not reach the global db). The pair lock is in locks.sql.ts.
 */
import { TRPCError } from "@trpc/server";
import { resolveClaimAliases } from "~/server/services/shared-expenses/identity";
import type { ParticipantRef } from "~/server/services/shared-expenses/types";
import type { Prisma, PrismaClient } from "~prisma";

type Tx = Prisma.TransactionClient | PrismaClient;

/** `me` and `ref` must share at least one expense (and a shadow must exist). */
export async function assertRelationship(
	tx: Tx,
	me: ParticipantRef,
	ref: ParticipantRef,
): Promise<void> {
	if (ref.participantType === "shadow") {
		const profile = await tx.shadowProfile.findUnique({
			where: { id: ref.participantId },
			select: { id: true },
		});
		if (!profile) {
			throw new TRPCError({ code: "NOT_FOUND", message: "Person not found" });
		}
	}

	const other = {
		participantType: ref.participantType,
		participantId: ref.participantId,
	};
	// RLS shows a split participant only their own split row, so "both are
	// split members" alone misses a debtor whose creditor paid: the payer of a
	// transaction you are in counts too.
	const count = await tx.sharedTransaction.count({
		where: {
			OR: [
				{
					AND: [
						{ splitParticipants: { some: me } },
						{ splitParticipants: { some: other } },
					],
				},
				{
					splitParticipants: { some: me },
					paidByType: other.participantType,
					paidById: other.participantId,
				},
				{
					splitParticipants: { some: other },
					paidByType: me.participantType,
					paidById: me.participantId,
				},
			],
		},
	});

	if (!count) {
		throw new TRPCError({
			code: "NOT_FOUND",
			message: "No financial relationship found with this person",
		});
	}
}

/**
 * A client-supplied project must be one `me` is or was part of: a current
 * participant, or the payer or a split member of one of its expenses (claim
 * aliases count). Removing someone from a project keeps their expenses and
 * balances, and they must still be able to settle those. The counterparty
 * needs no check: a balance between the two in the project only exists if
 * both have history in it.
 */
export async function assertProjectInvolvement(
	tx: Tx,
	me: ParticipantRef,
	projectId: string,
): Promise<void> {
	const { aliasesByKey } = await resolveClaimAliases(tx, [me]);
	const myRefs = aliasesByKey.get(
		`${me.participantType}:${me.participantId}`,
	) ?? [me];
	const refConds = myRefs.map((r) => ({
		participantType: r.participantType,
		participantId: r.participantId,
	}));

	const members = await tx.projectParticipant.findMany({
		where: { projectId, OR: refConds },
		select: { id: true },
		take: 1,
	});
	if (members.length > 0) return;

	const involvedExpenses = await tx.sharedTransaction.count({
		where: {
			projectId,
			OR: [
				...refConds.map((r) => ({
					paidByType: r.participantType,
					paidById: r.participantId,
				})),
				...refConds.map((r) => ({ splitParticipants: { some: r } })),
			],
		},
	});
	if (involvedExpenses > 0) return;

	throw new TRPCError({
		code: "FORBIDDEN",
		message: "You are not part of this project",
	});
}
