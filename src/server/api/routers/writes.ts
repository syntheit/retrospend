import { isValidIdempotencyKey } from "@retrospend/api-contract/common";
import { z } from "zod";
import { askWrite } from "~/server/api/keyed-write";
import { createTRPCRouter, protectedProcedure } from "~/server/api/trpc";

export const writesRouter = createTRPCRouter({
	/**
	 * What became of a save that got no answer, by its key: the same path and
	 * input, word for word. It never writes. A mutation all the same, so a note
	 * in the input does not land in a URL.
	 */
	ask: protectedProcedure
		.input(
			z.object({
				key: z.string().refine(isValidIdempotencyKey),
				path: z.string().min(1).max(200),
				input: z.unknown(),
			}),
		)
		.mutation(({ ctx, input }) =>
			askWrite({
				db: ctx.db,
				userId: ctx.session.user.id,
				key: input.key,
				path: input.path,
				input: input.input,
			}),
		),
});
