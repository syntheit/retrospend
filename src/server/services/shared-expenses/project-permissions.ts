import {
	deriveCanModify,
	ROLE_RANK,
	strongestRoles,
} from "@retrospend/domain/project-roles";
import { TRPCError } from "@trpc/server";
import type { Prisma, PrismaClient, ProjectParticipant } from "~prisma";
import type { ParticipantRef } from "./types";

type TransactionWithParticipants = Prisma.SharedTransactionGetPayload<{
	include: { splitParticipants: true };
}>;

type DbClient = PrismaClient | Prisma.TransactionClient;

export { deriveCanModify };

/**
 * Builds a `projectId -> highest role` map for the caller across the given
 * projects. The caller is expressed as one or more participant refs
 * (`callerRefs`) so that all of a person's claim aliases, e.g. a claimed
 * shadow and the user who claimed it, are considered together. If the caller
 * holds a membership under any alias, that role is returned; when multiple
 * aliases are members of the same project the highest-ranked role wins.
 *
 * This is what powers the read-side `canEdit`/`canDelete` flags: a project's
 * ORGANIZER/EDITOR must see edit affordances on EVERY expense in that project,
 * even ones they didn't create and even ones surfaced (in the person view)
 * under a different alias identity. Keying the lookup on a single canonical ref
 * would leave `role` undefined for those rows and wrongly gate the ⋯ menu off.
 */
export async function buildCallerRoleMap(
	db: DbClient,
	callerRefs: ParticipantRef[],
	projectIds: string[],
): Promise<Map<string, string>> {
	if (projectIds.length === 0 || callerRefs.length === 0) return new Map();

	const memberships = await (db as PrismaClient).projectParticipant.findMany({
		where: {
			projectId: { in: projectIds },
			OR: callerRefs.map((ref) => ({
				participantType: ref.participantType,
				participantId: ref.participantId,
			})),
		},
		select: { projectId: true, role: true },
	});

	return strongestRoles(memberships);
}

/**
 * Fetches the ProjectParticipant record for the given participant and verifies
 * their role meets the minimum required. Throws FORBIDDEN or NOT_FOUND on failure.
 *
 * For "viewerLink" participants (anonymous viewers authenticated via a magic link),
 * no DB lookup is performed - they always hold VIEWER role.
 */
export async function requireProjectRole(
	db: DbClient,
	projectId: string,
	participantType: "user" | "guest" | "shadow" | "viewerLink",
	participantId: string,
	minimumRole: "VIEWER" | "CONTRIBUTOR" | "EDITOR" | "ORGANIZER",
): Promise<ProjectParticipant> {
	// Anonymous viewer link: no ProjectParticipant record exists; role is always VIEWER.
	if (participantType === "viewerLink") {
		const requiredRank = ROLE_RANK[minimumRole] ?? 0;
		if (requiredRank > (ROLE_RANK.VIEWER ?? 0)) {
			throw new TRPCError({
				code: "FORBIDDEN",
				message: `This action requires the ${minimumRole} role or higher`,
			});
		}
		return {
			id: `viewerLink:${participantId}`,
			projectId,
			participantType: "guest",
			participantId,
			role: "VIEWER",
			joinedAt: new Date(),
		} as unknown as ProjectParticipant;
	}

	const participant = await (db as PrismaClient).projectParticipant.findUnique({
		where: {
			projectId_participantType_participantId: {
				projectId,
				participantType,
				participantId,
			},
		},
	});

	if (!participant) {
		throw new TRPCError({
			code: "NOT_FOUND",
			message: "You are not a participant of this project",
		});
	}

	const participantRank = ROLE_RANK[participant.role] ?? -1;
	const requiredRank = ROLE_RANK[minimumRole] ?? 0;

	if (participantRank < requiredRank) {
		throw new TRPCError({
			code: "FORBIDDEN",
			message: `This action requires the ${minimumRole} role or higher`,
		});
	}

	return participant;
}

/**
 * Fetches a SharedTransaction, verifies the caller has permission to modify
 * (edit or delete) it, and returns the full record including splitParticipants.
 *
 * Permission rules:
 * - Settled (isLocked) transactions: nobody can modify
 * - Correction rows, and expenses that have corrections: nobody can modify
 * - Standalone (no projectId): only the creator
 * - Project-scoped:
 *   - ORGANIZER / EDITOR: can modify any transaction
 *   - CONTRIBUTOR: can only modify transactions they created
 *   - VIEWER: cannot modify anything
 *
 * `movingTo` is the project an edit puts it in: whoever moved it away may take
 * that back (takesBackOwnMove), whatever they may do where it is now.
 *
 * Throws TRPCError (NOT_FOUND or FORBIDDEN) on failure.
 */
export async function assertCanModifyTransaction(
	db: DbClient,
	transactionId: string,
	participantType: "user" | "guest" | "shadow",
	participantId: string,
	movingTo?: string | null,
): Promise<TransactionWithParticipants> {
	const transaction = await (db as PrismaClient).sharedTransaction.findUnique({
		where: { id: transactionId },
		include: {
			splitParticipants: true,
			_count: { select: { corrections: true } },
		},
	});

	if (!transaction) {
		throw new TRPCError({
			code: "NOT_FOUND",
			message: "Shared transaction not found",
		});
	}

	if (transaction.isLocked) {
		throw new TRPCError({
			code: "FORBIDDEN",
			message: "Settled transactions cannot be modified",
		});
	}

	// A correction is undone, not edited (2C.2); an expense that has
	// corrections stays as it was, since they are the difference from it.
	if (transaction.correctsId) {
		throw new TRPCError({
			code: "FORBIDDEN",
			message: "A correction cannot be edited. Undo it instead",
		});
	}
	const corrections = transaction._count?.corrections ?? 0;
	if (corrections > 0) {
		throw new TRPCError({
			code: "FORBIDDEN",
			message: "This expense has corrections. Undo them first",
		});
	}

	const actor = { participantType, participantId };
	const isCreator = isCreatorOf(transaction, actor);
	if (!isCreator && (await takesBackOwnMove(db, transaction, actor, movingTo)))
		return transaction;

	if (transaction.projectId) {
		const projectParticipant = await (
			db as PrismaClient
		).projectParticipant.findUnique({
			where: {
				projectId_participantType_participantId: {
					projectId: transaction.projectId,
					participantType,
					participantId,
				},
			},
		});

		if (!projectParticipant) {
			throw new TRPCError({
				code: "FORBIDDEN",
				message: "You are not a participant of this project",
			});
		}

		const role = projectParticipant.role;
		if (role === "ORGANIZER" || role === "EDITOR") {
			return transaction;
		}
		if (role === "CONTRIBUTOR") {
			if (!isCreator) {
				throw new TRPCError({
					code: "FORBIDDEN",
					message: "You can only edit expenses you created",
				});
			}
			return transaction;
		}
		// VIEWER
		throw new TRPCError({
			code: "FORBIDDEN",
			message: "Viewers cannot edit or delete expenses",
		});
	}

	// Standalone transaction
	if (!isCreator) {
		throw new TRPCError({
			code: "FORBIDDEN",
			message: "Only the creator can edit this expense",
		});
	}

	return transaction;
}

/**
 * Who may move an expense to another project, or out of every project (null).
 * It takes what the database asks of the row where it lands: to have added it,
 * to have paid for it, or to be an EDITOR there. Without this the refusal is
 * the database's, a server error. An edit that keeps the project passes.
 *
 * Answers whether the mover may write everybody's shares there. A payer who is
 * neither its creator nor an editor there may not, so they move it as it is
 * and change nothing anybody owes in the same edit (`moveAlone`).
 */
export async function assertCanMoveTransaction(
	db: DbClient,
	existing: Pick<
		TransactionWithParticipants,
		"projectId" | "createdByType" | "createdById" | "paidByType" | "paidById"
	>,
	edit: { projectId?: string | null },
	actor: ParticipantRef,
): Promise<boolean> {
	const to = edit.projectId;
	if (to === undefined || to === existing.projectId) return true;
	const isCreator = isCreatorOf(existing, actor);
	const mayMove = isCreator || isPayerOf(existing, actor);
	if (to === null) {
		if (mayMove) return isCreator;
		throw new TRPCError({
			code: "FORBIDDEN",
			message:
				"Only the person who added or paid this expense can take it out of its project",
		});
	}
	// Moving into a project takes the same role as creating there.
	const { role } = await requireProjectRole(
		db,
		to,
		actor.participantType,
		actor.participantId,
		mayMove ? "CONTRIBUTOR" : "EDITOR",
	);
	return isCreator || isEditor(role);
}

/** The answer to a move that would also change a debt without a say over it. */
export const moveAlone = () =>
	new TRPCError({
		code: "FORBIDDEN",
		message:
			"Save the new amount, currency, date, payer or split first, then move this expense",
	});

const isEditor = (role: string | undefined) =>
	role === "EDITOR" || role === "ORGANIZER";
const isCreatorOf = (
	t: { createdByType: string; createdById: string },
	who: ParticipantRef,
) =>
	t.createdByType === who.participantType &&
	t.createdById === who.participantId;
const isPayerOf = (
	t: { paidByType: string; paidById: string },
	who: ParticipantRef,
) => t.paidByType === who.participantType && t.paidById === who.participantId;

/**
 * Whether an edit puts the expense back where this person's own last edit took
 * it from. A payer who moved it to where they may not edit it could not undo
 * that otherwise. The audit log says so, not the caller: the last edit of the
 * expense is theirs and is that move, and they still edit the project.
 */
async function takesBackOwnMove(
	db: DbClient,
	transaction: TransactionWithParticipants,
	actor: ParticipantRef,
	to: string | null | undefined,
): Promise<boolean> {
	if (!to || !isPayerOf(transaction, actor)) return false;
	const last = await (db as PrismaClient).auditLogEntry.findFirst({
		where: {
			targetType: "SHARED_TRANSACTION",
			targetId: transaction.id,
			action: "EDITED",
		},
		orderBy: [{ timestamp: "desc" }, { id: "desc" }],
		select: { actorType: true, actorId: true, changes: true },
	});
	const moved = (
		last?.changes as {
			projectId?: { old?: string | null; new?: string | null };
		} | null
	)?.projectId;
	if (
		last?.actorType !== actor.participantType ||
		last.actorId !== actor.participantId ||
		moved?.old !== to ||
		(moved.new ?? null) !== transaction.projectId
	)
		return false;
	const roles = await buildCallerRoleMap(db, [actor], [to]);
	return isEditor(roles.get(to));
}
