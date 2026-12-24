/**
 * v1 without its middleware: on a phone there is no request, so no session,
 * scope, rate limit, idempotency record or event. oRPC still checks every
 * input and output against the contract.
 */
import { implement } from "@orpc/server";
import { contract } from "@retrospend/api-contract";
import { problem } from "~/server/api/v1/errors";
import type { V1Context, V1User } from "~/server/api/v1/middleware";

export const v1 = implement(contract).$context<V1Context>();

export function signedIn(context: V1Context): V1User {
	if (!context.user) throw problem("unauthenticated");
	return context.user;
}
