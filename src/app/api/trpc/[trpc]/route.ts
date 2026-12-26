import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import type { NextRequest } from "next/server";

import { onTrpcError } from "~/server/api/error-formatter";
import { appRouter } from "~/server/api/root";
import { createTRPCContext } from "~/server/api/trpc";
import { noStore } from "~/server/no-store";

/**
 * This wraps the `createTRPCContext` helper and provides the required context for the tRPC API when
 * handling a HTTP request (e.g. when you make requests from Client Components).
 */
const createContext = async (req: NextRequest) => {
	return createTRPCContext({
		headers: req.headers,
	});
};

// Some answers carry secrets (a new token, a share link), so none is kept.
const handler = async (req: NextRequest) =>
	noStore(
		await fetchRequestHandler({
			endpoint: "/api/trpc",
			req,
			router: appRouter,
			createContext: () => createContext(req),
			onError: onTrpcError,
		}),
	);

export { handler as GET, handler as POST };
