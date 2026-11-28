import { EnvelopeError } from "@retrospend/domain/envelope/errors";
import { TRPCError } from "@trpc/server";
import { ENVELOPE_REFUSAL } from "~/server/services/envelope/refusal-map";
import type { Caller } from "../caller";

/** Every budget route needs the time zone the middleware resolved. */
export type BudgetCaller = Caller & { timeZone: string };

/**
 * Engine errors leave as the tRPC codes of the shared map (refusal-map.ts); the
 * v1 problem mapper then reads the same map for the stable problem code.
 */
export async function withEnvelopeErrors<T>(run: () => Promise<T>): Promise<T> {
	try {
		return await run();
	} catch (error) {
		if (error instanceof EnvelopeError)
			throw new TRPCError({
				code: ENVELOPE_REFUSAL[error.code].trpc,
				message: error.message,
				cause: error,
			});
		throw error;
	}
}
