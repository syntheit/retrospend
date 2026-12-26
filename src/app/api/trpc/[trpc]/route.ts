import { IDEMPOTENCY_HEADER } from "@retrospend/api-contract/common";
import {
	type FetchCreateContextFnOptions,
	fetchRequestHandler,
} from "@trpc/server/adapters/fetch";
import type { NextRequest } from "next/server";

import { onTrpcError } from "~/server/api/error-formatter";
import { KeyRefusedError } from "~/server/api/keyed-write";
import { appRouter } from "~/server/api/root";
import { createTRPCContext } from "~/server/api/trpc";
import { noStore } from "~/server/no-store";

/**
 * This wraps the `createTRPCContext` helper and provides the required context for the tRPC API when
 * handling a HTTP request (e.g. when you make requests from Client Components).
 */
const createContext = async (
	req: NextRequest,
	info: FetchCreateContextFnOptions["info"],
) => {
	const keyed = req.headers.get(IDEMPOTENCY_HEADER) ?? undefined;
	// One request has one key, and a key is good for one write.
	if (keyed !== undefined && info.isBatchCall)
		throw new KeyRefusedError("A batch takes no Idempotency-Key");
	return createTRPCContext({ headers: req.headers, keyed });
};

// Some answers carry secrets (a new token, a share link), so none is kept.
const handler = async (req: NextRequest) =>
	noStore(
		await fetchRequestHandler({
			endpoint: "/api/trpc",
			req,
			router: appRouter,
			createContext: ({ info }) => createContext(req, info),
			onError: onTrpcError,
		}),
	);

export { handler as GET, handler as POST };
