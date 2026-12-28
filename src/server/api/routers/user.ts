import { z } from "zod";
import { createTRPCRouter, protectedProcedure } from "~/server/api/trpc";
import {
	deleteOwnAccount,
	isLastAdminAccount,
	previewOwnAccountDeletion,
} from "~/server/services/account-deletion.service";

export const userRouter = createTRPCRouter({
	previewAccountDeletion: protectedProcedure.query(async ({ ctx }) => ({
		...(await previewOwnAccountDeletion(ctx.session.user.id)),
		// Web only: the sheet says so up front instead of after the password.
		onlyAdmin: await isLastAdminAccount(ctx.session.user),
	})),

	deleteAccount: protectedProcedure
		.input(
			z.object({
				password: z.string().min(1, "Password is required"),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			await deleteOwnAccount(ctx.session.user, input.password);

			return { success: true };
		}),
});
