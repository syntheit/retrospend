import {
	currencyCodeSchema,
	entryDateSchema,
	userText,
	userTextOrEmpty,
} from "@retrospend/api-contract/common";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { categoryIdSchema, projectIdSchema } from "~/lib/schemas/row-ids";
import {
	assertGuestProjectScope,
	assertWritableParticipant,
	createTRPCRouter,
	guestOrProtectedProcedure,
} from "~/server/api/trpc";
import {
	withShownCreated,
	withShownSplitRow,
} from "~/server/services/category/category-shown";
import { participantRefSchema } from "~/server/services/payments/input";
import { deleteSharedAndRecord } from "~/server/services/shared-expenses/delete-tell";
import {
	receiptUrlSchema,
	splitModeEnum,
	splitParticipantSchema,
} from "~/server/services/shared-expenses/input";
import { SharedTransactionService } from "~/server/services/shared-expenses/transaction.service";
import {
	canModifySharedTransaction,
	getSharedTransactionDetail,
} from "~/server/services/shared-expenses/transaction-detail";

export const sharedTransactionRouter = createTRPCRouter({
	create: guestOrProtectedProcedure
		.input(
			z.object({
				/** Client-made, so a second try is refused beside the first (id_taken). */
				id: z.uuid().optional(),
				amount: z.number().positive("Amount must be positive"),
				currency: currencyCodeSchema,
				description: userText("shared_expense.description", 500),
				categoryId: categoryIdSchema.optional(),
				date: entryDateSchema,
				paidBy: participantRefSchema,
				splitWith: z
					.array(splitParticipantSchema)
					.min(1, "A shared expense must have at least 1 participant"),
				splitMode: splitModeEnum,
				projectId: projectIdSchema.optional(),
				notes: userTextOrEmpty("shared_expense.notes", 5000).optional(),
				receiptUrl: receiptUrlSchema.optional(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const actor = assertWritableParticipant(ctx.participant);
			if (input.projectId)
				assertGuestProjectScope(ctx.participant, input.projectId);
			const service = new SharedTransactionService(ctx.db, actor);
			return await withShownCreated(await service.create(input), actor);
		}),

	update: guestOrProtectedProcedure
		.input(
			z.object({
				id: z.string().min(1),
				amount: z.number().positive("Amount must be positive").optional(),
				currency: currencyCodeSchema.optional(),
				description: userText("shared_expense.description", 500).optional(),
				categoryId: categoryIdSchema.nullish(),
				date: entryDateSchema.optional(),
				paidBy: participantRefSchema.optional(),
				splitWith: z
					.array(splitParticipantSchema)
					.min(1, "A shared expense must have at least 1 participant")
					.optional(),
				splitMode: splitModeEnum.optional(),
				projectId: projectIdSchema.nullish(),
				notes: userTextOrEmpty("shared_expense.notes", 5000).nullish(),
				receiptUrl: receiptUrlSchema.nullish(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const actor = assertWritableParticipant(ctx.participant);
			// A guest can't move an expense out of their project, same as create.
			if (input.projectId) {
				assertGuestProjectScope(ctx.participant, input.projectId);
			} else if (
				input.projectId === null &&
				actor.participantType === "guest"
			) {
				throw new TRPCError({
					code: "FORBIDDEN",
					message: "Guests must keep expenses in their project",
				});
			}
			const service = new SharedTransactionService(ctx.db, actor);
			return await withShownSplitRow(await service.update(input), actor);
		}),

	delete: guestOrProtectedProcedure
		.input(
			z.object({
				id: z.string().min(1),
				// A removal that changes who owes whom needs confirmUnsettled, or
				// for payments that covered it `settled` (D12, delete-guard.ts).
				confirmUnsettled: z.boolean().optional(),
				settled: z.enum(["KEEP_CREDIT", "VOID_PAYMENT"]).optional(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const actor = assertWritableParticipant(ctx.participant);
			await deleteSharedAndRecord(ctx.db, actor, input.id, input);
			return { success: true };
		}),

	getById: guestOrProtectedProcedure
		.input(z.object({ id: z.string().min(1) }))
		.query(({ ctx, input }) =>
			getSharedTransactionDetail(ctx.db, ctx.participant, input.id),
		),

	canModify: guestOrProtectedProcedure
		.input(z.object({ transactionId: z.string().min(1) }))
		.query(({ ctx, input }) =>
			canModifySharedTransaction(ctx.db, ctx.participant, input.transactionId),
		),
});
