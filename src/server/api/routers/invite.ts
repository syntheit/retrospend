import { TRPCError } from "@trpc/server";
import crypto from "crypto";
import { z } from "zod";
import {
	adminListProcedure,
	adminProcedure,
	createTRPCRouter,
	protectedProcedure,
	publicProcedure,
} from "~/server/api/trpc";
import { forgetHold } from "~/server/services/auth/invite-claim";
import { isAllowAllUsersToGenerateInvitesEnabled } from "~/server/services/settings";
import { Prisma } from "~prisma";

/**
 * Generates a random 8-character invite code using uppercase letters and numbers
 */
function generateInviteCode(): string {
	const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
	const bytes = crypto.randomBytes(8);
	let result = "";
	for (let i = 0; i < 8; i++) {
		result += chars.charAt(bytes[i]! % chars.length);
	}
	return result;
}

export const inviteRouter = createTRPCRouter({
	list: adminListProcedure("invites")
		.input(
			z.object({
				status: z.enum(["all", "active", "used"]).default("active"),
				page: z.number().min(1).default(1),
				pageSize: z.number().min(1).max(100).default(10),
			}),
		)
		.query(async ({ ctx, input }) => {
			const { db } = ctx;
			const { status, page, pageSize } = input;

			const where: { usedAt?: null | { not: null } } = {};
			if (status === "active") where.usedAt = null;
			else if (status === "used") where.usedAt = { not: null };

			const [totalCount, inviteCodes] = await Promise.all([
				db.inviteCode.count({ where }),
				db.inviteCode.findMany({
					where,
					include: {
						createdBy: {
							select: {
								username: true,
								name: true,
							},
						},
						usedBy: {
							select: {
								username: true,
								name: true,
							},
						},
					},
					orderBy: [{ createdAt: "desc" }, { id: "desc" }],
					skip: (page - 1) * pageSize,
					take: pageSize,
				}),
			]);

			return {
				items: inviteCodes.map((code) => ({
					id: code.id,
					code: code.code,
					isActive: code.isActive,
					usedAt: code.usedAt,
					expiresAt: code.expiresAt,
					createdAt: code.createdAt,
					createdBy: code.createdBy,
					usedBy: code.usedBy,
					status: code.usedAt ? "Used" : "Active",
				})),
				pagination: {
					totalCount,
					page,
					pageSize,
					totalPages: Math.ceil(totalCount / pageSize),
				},
			};
		}),

	generate: adminProcedure.mutation(async ({ ctx }) => {
		const { db, session } = ctx;

		let code: string;
		let attempts = 0;
		const maxAttempts = 10;

		do {
			if (attempts >= maxAttempts) {
				throw new TRPCError({
					code: "INTERNAL_SERVER_ERROR",
					message:
						"Failed to generate unique invite code after multiple attempts",
				});
			}
			code = generateInviteCode();
			attempts++;
		} while (
			await db.inviteCode.findUnique({
				where: { code },
			})
		);

		const inviteCode = await db.inviteCode.create({
			data: {
				code,
				createdById: session.user.id,
			},
		});

		return {
			code: inviteCode.code,
			createdAt: inviteCode.createdAt,
		};
	}),

	validate: publicProcedure
		.input(z.object({ code: z.string().min(1).max(20) }))
		.query(async ({ ctx, input }) => {
			const { db } = ctx;

			// Add artificial delay to slow down brute-force attempts
			await new Promise((resolve) =>
				setTimeout(resolve, 200 + Math.random() * 300),
			);

			const inviteCode = await db.inviteCode.findUnique({
				where: { code: input.code },
			});

			const isValid = inviteCode?.isActive && inviteCode.usedAt === null;

			return {
				valid: isValid,
			};
		}),

	delete: adminProcedure
		.input(z.object({ id: z.cuid() }))
		.mutation(async ({ ctx, input }) => {
			const { db } = ctx;
			const inviteCode = await db.inviteCode.findUnique({
				where: { id: input.id },
			});

			if (!inviteCode) {
				throw new TRPCError({
					code: "NOT_FOUND",
					message: "Invite code not found",
				});
			}

			await db.inviteCode.delete({
				where: { id: input.id },
			});
			await forgetHold(input.id);

			return { success: true };
		}),

	listUserCodes: protectedProcedure
		.input(
			z.object({
				status: z.enum(["all", "active", "used"]).default("active"),
				page: z.number().min(1).default(1),
				pageSize: z.number().min(1).max(100).default(10),
			}),
		)
		.query(async ({ ctx, input }) => {
			const { db, session } = ctx;
			const { status, page, pageSize } = input;

			const isEnabled = await isAllowAllUsersToGenerateInvitesEnabled();
			if (!isEnabled) {
				throw new TRPCError({
					code: "FORBIDDEN",
					message: "Invite code generation is not enabled for users",
				});
			}

			const where: { createdById: string; usedAt?: null | { not: null } } = {
				createdById: session.user.id,
			};

			if (status === "active") where.usedAt = null;
			else if (status === "used") where.usedAt = { not: null };

			const [totalCount, inviteCodes] = await Promise.all([
				db.inviteCode.count({ where }),
				db.inviteCode.findMany({
					where,
					include: {
						createdBy: {
							select: {
								username: true,
								name: true,
							},
						},
						usedBy: {
							select: {
								username: true,
								name: true,
							},
						},
					},
					orderBy: [{ createdAt: "desc" }, { id: "desc" }],
					skip: (page - 1) * pageSize,
					take: pageSize,
				}),
			]);

			return {
				items: inviteCodes.map((code) => ({
					id: code.id,
					code: code.code,
					isActive: code.isActive,
					usedAt: code.usedAt,
					expiresAt: code.expiresAt,
					createdAt: code.createdAt,
					createdBy: code.createdBy,
					usedBy: code.usedBy,
					status: code.usedAt ? "Used" : "Active",
				})),
				pagination: {
					totalCount,
					page,
					pageSize,
					totalPages: Math.ceil(totalCount / pageSize),
				},
			};
		}),

	generateUserCode: protectedProcedure.mutation(async ({ ctx }) => {
		const { db, session } = ctx;

		const isEnabled = await isAllowAllUsersToGenerateInvitesEnabled();
		if (!isEnabled) {
			throw new TRPCError({
				code: "FORBIDDEN",
				message: "Invite code generation is not enabled for users",
			});
		}

		// A code another user already holds is invisible here (row-level
		// security), so a clash shows up as a unique violation on create.
		for (let attempt = 0; attempt < 10; attempt++) {
			try {
				const inviteCode = await db.inviteCode.create({
					data: { code: generateInviteCode(), createdById: session.user.id },
				});
				return {
					code: inviteCode.code,
					createdAt: inviteCode.createdAt,
				};
			} catch (error) {
				if (
					!(error instanceof Prisma.PrismaClientKnownRequestError) ||
					error.code !== "P2002"
				)
					throw error;
			}
		}
		throw new TRPCError({
			code: "INTERNAL_SERVER_ERROR",
			message: "Failed to generate unique invite code after multiple attempts",
		});
	}),

	deleteUserCode: protectedProcedure
		.input(z.object({ id: z.cuid() }))
		.mutation(async ({ ctx, input }) => {
			const { db, session } = ctx;

			const isEnabled = await isAllowAllUsersToGenerateInvitesEnabled();
			if (!isEnabled) {
				throw new TRPCError({
					code: "FORBIDDEN",
					message: "Invite code management is not enabled for users",
				});
			}

			const inviteCode = await db.inviteCode.findFirst({
				where: {
					id: input.id,
					createdById: session.user.id,
				},
			});

			if (!inviteCode) {
				throw new TRPCError({
					code: "NOT_FOUND",
					message: "Invite code not found or access denied",
				});
			}

			await db.inviteCode.delete({
				where: { id: input.id },
			});
			await forgetHold(input.id);

			return { success: true };
		}),
});
