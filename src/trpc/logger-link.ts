import { loggerLink } from "@trpc/client";
import type { AnyRouter } from "@trpc/server";
import { redactSecrets } from "~/lib/redact-secrets";

/**
 * tRPC's own log in the browser console: every call while developing, and in
 * production the ones that failed. It prints a call's input, so passwords and
 * credential texts are taken out of all it prints, here and nowhere else.
 */
export const appLoggerLink = <Router extends AnyRouter>() =>
	loggerLink<Router>({
		enabled: (op) =>
			process.env.NODE_ENV === "development" ||
			(op.direction === "down" && op.result instanceof Error),
		console: {
			log: (...args) => console.log(...args.map(redactSecrets)),
			error: (...args) => console.error(...args.map(redactSecrets)),
		},
	});
