/**
 * What every envelope procedure shares (envelope.ts, envelope-money.ts):
 * signed in, the flag on, domain errors mapped to tRPC codes by the map the
 * v1 problems share (services/envelope/refusal-map.ts),
 * and money writes as preview (rolled back) and apply (committed) of the
 * same mutation (R30).
 */

import { EnvelopeError } from "@retrospend/domain/envelope/errors";
import { TRPCError } from "@trpc/server";
import {
	applyOutputSchema,
	movementResultSchema,
	previewOutputSchema,
} from "~/lib/schemas/envelope";
import { protectedProcedure } from "~/server/api/trpc";
import { ENVELOPE_REFUSAL } from "~/server/services/envelope/refusal-map";
import { forUser, type MoneyMutation } from "~/server/services/preview";

/** Signed in; domain errors leave as tRPC codes in one place. */
export const envelopeProcedure = protectedProcedure.use(
	async ({ ctx, next }) => {
		const result = await next();
		if (!result.ok && result.error.cause instanceof EnvelopeError) {
			throw new TRPCError({
				code: ENVELOPE_REFUSAL[result.error.cause.code].trpc,
				message: result.error.cause.message,
				cause: result.error.cause,
			});
		}
		return result;
	},
);

export const movementPreview = previewOutputSchema(movementResultSchema);
export const movementApply = applyOutputSchema(movementResultSchema);

type Ctx = { ctx: { session: { user: { id: string } } } };

/** A money write rolled back (R30): what it would change. */
export const preview =
	<I, V>(mutation: MoneyMutation<I, V>) =>
	({ ctx, input }: Ctx & { input: I }) =>
		forUser(ctx.session.user.id).preview(mutation, input);

/** The same write committed, with its undo token. */
export const apply =
	<I, V>(mutation: MoneyMutation<I, V>) =>
	({ ctx, input }: Ctx & { input: I }) =>
		forUser(ctx.session.user.id).apply(mutation, input);
