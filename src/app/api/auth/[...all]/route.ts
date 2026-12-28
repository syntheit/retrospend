import { toNextJsHandler } from "better-auth/next-js";

import { auth } from "~/server/better-auth";
import { withClientAddress } from "~/server/lib/client-address";
import { noStore } from "~/server/no-store";

const handler = toNextJsHandler(auth.handler);

// Sign-in exchanges carry the derived secret and answer session tokens, so no
// answer of this route may be kept by a client.
export const GET = async (request: Request) =>
	noStore(await handler.GET(withClientAddress(request)));
export const POST = async (request: Request) =>
	noStore(await handler.POST(withClientAddress(request)));
