/**
 * Who a shared expense in a project may name: its members, and the people the
 * writer may bring in with it. Creating and editing one ask the same here.
 */
import { TRPCError } from "@trpc/server";
import type { Prisma } from "~prisma";
import type { SplitParticipantInput } from "./transaction-input";
import type { ParticipantRef } from "./types";

/**
 * Validates that the non-shadow paidBy and splitWith refs are actual members
 * of the project (prevents phantom balances from arbitrary refs). Shadows are
 * exempt: CREATE/UPDATE auto-add them. Used by both create and update so the
 * two paths enforce membership identically.
 */
export async function requireProjectMembers(
	tx: Prisma.TransactionClient,
	projectId: string,
	paidBy: ParticipantRef,
	splitWith: SplitParticipantInput[],
): Promise<void> {
	const refsToValidate: ParticipantRef[] = [];
	if (paidBy.participantType !== "shadow") {
		refsToValidate.push(paidBy);
	}
	for (const p of splitWith) {
		if (p.participantType !== "shadow") {
			refsToValidate.push(p);
		}
	}
	if (refsToValidate.length === 0) return;

	const validParticipants = await tx.projectParticipant.findMany({
		where: {
			projectId,
			OR: refsToValidate.map((r) => ({
				participantType: r.participantType,
				participantId: r.participantId,
			})),
		},
		select: { participantType: true, participantId: true },
	});
	const validKeys = new Set(
		validParticipants.map((vp) => `${vp.participantType}:${vp.participantId}`),
	);
	for (const ref of refsToValidate) {
		const key = `${ref.participantType}:${ref.participantId}`;
		if (!validKeys.has(key)) {
			throw new TRPCError({
				code: "BAD_REQUEST",
				message: `Participant ${ref.participantId} is not a member of this project`,
			});
		}
	}
}

/**
 * Shadows that aren't in the project yet get auto-added to it, which also
 * puts them on the path to being claimed through this project. So the actor
 * may only bring in a shadow they created, or one already in another project
 * where they are EDITOR or ORGANIZER. Using a shadow that is already in this
 * project is fine for anyone who may write here. Guests can only use shadows
 * already in their project. Without this anyone could pull an arbitrary
 * shadow id into their own project.
 */
export async function assertShadowsAddable(
	tx: Prisma.TransactionClient,
	actor: ParticipantRef,
	projectId: string,
	refs: ParticipantRef[],
): Promise<void> {
	const shadowIds = [
		...new Set(
			refs
				.filter((r) => r.participantType === "shadow")
				.map((r) => r.participantId),
		),
	];
	for (const shadowId of shadowIds) {
		const alreadyIn = await tx.projectParticipant.findUnique({
			where: {
				projectId_participantType_participantId: {
					projectId,
					participantType: "shadow",
					participantId: shadowId,
				},
			},
			select: { id: true },
		});
		if (alreadyIn) continue;

		if (
			actor.participantType === "user" &&
			(await canUseShadow(tx, actor, shadowId))
		) {
			continue;
		}

		throw new TRPCError({
			code: "FORBIDDEN",
			message: "You can only add people you know to this project",
		});
	}
}

/** See {@link assertShadowsAddable}. Only meaningful for user actors. */
async function canUseShadow(
	tx: Prisma.TransactionClient,
	actor: ParticipantRef,
	shadowId: string,
): Promise<boolean> {
	const shadow = await tx.shadowProfile.findUnique({
		where: { id: shadowId },
		select: { createdById: true },
	});
	if (shadow?.createdById === actor.participantId) return true;

	const shadowProjects = await tx.projectParticipant.findMany({
		where: { participantType: "shadow", participantId: shadowId },
		select: { projectId: true },
	});
	if (shadowProjects.length === 0) return false;

	const shared = await tx.projectParticipant.findMany({
		where: {
			projectId: { in: shadowProjects.map((p) => p.projectId) },
			participantType: "user",
			participantId: actor.participantId,
		},
		select: { role: true },
	});
	// Pulling a ghost into another project widens what claiming it grants,
	// and canMintClaimLink then needs EDITOR+ there too. So only someone who
	// already manages one of the ghost's projects may do it: a CONTRIBUTOR
	// must not be able to spread a ghost (and lock its organizer out of
	// claim links) just by splitting an expense with it.
	return shared.some((m) => m.role === "EDITOR" || m.role === "ORGANIZER");
}
