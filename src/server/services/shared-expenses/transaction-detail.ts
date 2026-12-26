import { toFloat } from "@retrospend/domain/precise-decimal";
import { TRPCError } from "@trpc/server";
import { shownCategoryOf } from "~/server/services/category/category-shown";
import {
	DELETED_USER_NAME,
	guestNameOf,
} from "~/server/services/deleted-sentinels";
import { getImageUrl } from "~/server/storage";
import type { Prisma, PrismaClient } from "~prisma";
import { SHARE_ORDER, sameParticipant } from "./types";

type Db = PrismaClient | Prisma.TransactionClient;

/** Who is asking: a person, a guest, or a read-only viewer link. */
export interface Viewer {
	participantType: "user" | "guest" | "viewerLink";
	participantId: string;
}

export interface SharedTransactionPermissions {
	canEdit: boolean;
	canDelete: boolean;
	/** Why not; absent when the answer is yes. */
	reason?: string;
}

const NO = (reason: string): SharedTransactionPermissions => ({
	canEdit: false,
	canDelete: false,
	reason,
});
const YES: SharedTransactionPermissions = { canEdit: true, canDelete: true };

/**
 * The one rule for who may edit or delete a shared expense: nobody on a
 * settled one; in a project, organizers and editors always and a contributor
 * their own; on a standalone expense, its creator.
 */
export async function sharedTransactionPermissions(
	db: Db,
	viewer: Viewer,
	tx: {
		projectId: string | null;
		isLocked: boolean;
		createdByType: string;
		createdById: string;
	},
): Promise<SharedTransactionPermissions> {
	if (viewer.participantType === "viewerLink") {
		return NO("Viewers cannot edit or delete expenses");
	}
	if (tx.isLocked) return NO("Transaction is settled");

	const { participantType, participantId } = viewer;
	const isCreator =
		tx.createdByType === participantType && tx.createdById === participantId;

	if (!tx.projectId) {
		return isCreator ? YES : NO("Only the creator can modify this expense");
	}
	const member = await db.projectParticipant.findUnique({
		where: {
			projectId_participantType_participantId: {
				projectId: tx.projectId,
				participantType,
				participantId,
			},
		},
	});
	if (!member) return NO("Not a participant in this project");
	if (member.role === "ORGANIZER" || member.role === "EDITOR") return YES;
	if (member.role === "CONTRIBUTOR") {
		return isCreator ? YES : NO("You can only modify expenses you created");
	}
	return NO("Viewers cannot edit or delete expenses");
}

/** canModify: the answer for a transaction id, with the reason when it is no. */
export async function canModifySharedTransaction(
	db: Db,
	viewer: Viewer,
	transactionId: string,
): Promise<SharedTransactionPermissions> {
	if (viewer.participantType === "viewerLink") {
		return NO("Viewers cannot edit or delete expenses");
	}
	const tx = await db.sharedTransaction.findUnique({
		where: { id: transactionId },
	});
	if (!tx) return NO("Transaction not found");
	return sharedTransactionPermissions(db, viewer, tx);
}

/** Display names and avatars for the people on one transaction, in three queries at most. */
async function resolvePeople(
	db: Db,
	people: { participantType: string; participantId: string }[],
) {
	const idsOf = (type: string) => [
		...new Set(
			people
				.filter((p) => p.participantType === type)
				.map((p) => p.participantId),
		),
	];
	const [userIds, shadowIds, guestIds] = [
		idsOf("user"),
		idsOf("shadow"),
		idsOf("guest"),
	];
	const [users, shadows, guests] = await Promise.all([
		userIds.length > 0
			? db.user.findMany({
					where: { id: { in: userIds } },
					select: { id: true, name: true, image: true, avatarPath: true },
				})
			: [],
		shadowIds.length > 0
			? db.shadowProfile.findMany({
					where: { id: { in: shadowIds } },
					select: { id: true, name: true },
				})
			: [],
		guestIds.length > 0
			? db.guestSession.findMany({
					where: { id: { in: guestIds } },
					select: { id: true, name: true },
				})
			: [],
	]);
	const userMap = new Map(users.map((u) => [u.id, u]));
	const shadowMap = new Map(shadows.map((s) => [s.id, s]));
	const guestMap = new Map(guests.map((g) => [g.id, g]));

	return {
		name: (type: string, id: string): string => {
			if (id === "DELETED_USER") return DELETED_USER_NAME;
			if (type === "user") return userMap.get(id)?.name ?? "Unknown";
			if (type === "shadow") return shadowMap.get(id)?.name ?? "Unknown";
			return guestNameOf(guestMap.get(id));
		},
		avatarUrl: (type: string, id: string): string | null => {
			if (type !== "user") return null;
			const u = userMap.get(id);
			return getImageUrl(u?.avatarPath ?? null) ?? u?.image ?? null;
		},
	};
}

/** getById: one shared expense as its participants and project members see it. */
export async function getSharedTransactionDetail(
	db: Db,
	viewer: Viewer,
	id: string,
) {
	// viewerLink participants are not split participants and cannot view individual transactions
	if (viewer.participantType === "viewerLink") {
		throw new TRPCError({
			code: "FORBIDDEN",
			message: "Viewers cannot access individual transaction details",
		});
	}
	const { participantType, participantId } = viewer;
	const me = { participantType, participantId };

	const tx = await db.sharedTransaction.findUnique({
		where: { id },
		include: {
			category: { select: { id: true, name: true, color: true } },
			project: { select: { id: true, name: true } },
			splitParticipants: {
				orderBy: SHARE_ORDER,
				select: {
					participantType: true,
					participantId: true,
					shareAmount: true,
					sharePercentage: true,
					shareUnits: true,
					verificationStatus: true,
				},
			},
		},
	});
	if (!tx) {
		throw new TRPCError({
			code: "NOT_FOUND",
			message: "Transaction not found",
		});
	}

	const isParticipant = tx.splitParticipants.some((sp) =>
		sameParticipant(sp, me),
	);
	if (!isParticipant) {
		// Allow project participants to view any transaction in their project
		const member = tx.projectId
			? await db.projectParticipant.findFirst({
					where: { projectId: tx.projectId, participantType, participantId },
					select: { id: true },
				})
			: null;
		if (!member) {
			throw new TRPCError({
				code: "FORBIDDEN",
				message: "Not a participant in this transaction",
			});
		}
	}

	const { canEdit, canDelete } = await sharedTransactionPermissions(
		db,
		viewer,
		tx,
	);
	const people = await resolvePeople(db, [
		...tx.splitParticipants,
		{ participantType: tx.paidByType, participantId: tx.paidById },
	]);

	// Only count other participants, the creator is auto-ACCEPTED on creation
	const hasVerifiedParticipants = tx.splitParticipants.some(
		(sp) =>
			!sameParticipant(sp, me) &&
			(sp.verificationStatus === "ACCEPTED" ||
				sp.verificationStatus === "AUTO_ACCEPTED"),
	);

	return {
		id: tx.id,
		description: tx.description,
		amount: toFloat(tx.amount),
		currency: tx.currency,
		date: tx.date,
		notes: tx.notes,
		splitMode: tx.splitMode,
		projectId: tx.projectId,
		projectName: tx.project?.name ?? null,
		isLocked: tx.isLocked,
		category: await shownCategoryOf(tx, viewer),
		paidBy: {
			participantType: tx.paidByType,
			participantId: tx.paidById,
			name: people.name(tx.paidByType, tx.paidById),
			avatarUrl: people.avatarUrl(tx.paidByType, tx.paidById),
		},
		splitParticipants: tx.splitParticipants.map((sp) => ({
			participantType: sp.participantType,
			participantId: sp.participantId,
			name: people.name(sp.participantType, sp.participantId),
			avatarUrl: people.avatarUrl(sp.participantType, sp.participantId),
			shareAmount: toFloat(sp.shareAmount),
			sharePercentage: sp.sharePercentage ? toFloat(sp.sharePercentage) : null,
			shareUnits: sp.shareUnits,
			verificationStatus: sp.verificationStatus,
		})),
		hasVerifiedParticipants,
		canEdit,
		canDelete,
		updatedAt: tx.updatedAt,
	};
}
