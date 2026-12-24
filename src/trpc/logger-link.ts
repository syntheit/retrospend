import { loggerLink } from "@trpc/client";
import type { AnyRouter } from "@trpc/server";
import { redactSecrets } from "~/lib/redact-secrets";

/**
 * A reset link's token. Not in the shared list: that one feeds the fingerprint
 * of a request, where another token has to count as another request.
 */
const TOKEN = /^token$/i;
const safe = (printed: unknown) => redactSecrets(printed, TOKEN);

/**
 * tRPC's own log in the browser console: every call while developing, and in
 * production the ones that failed. It prints a call's input, so passwords,
 * credential texts and reset tokens are taken out of all it prints, here and nowhere else.
 */
export const appLoggerLink = <Router extends AnyRouter>() =>
	loggerLink<Router>({
		enabled: (op) =>
			process.env.NODE_ENV === "development" ||
			(op.direction === "down" && op.result instanceof Error),
		console: {
			log: (...args) => console.log(...args.map(safe)),
			error: (...args) => console.error(...args.map(safe)),
		},
	});
