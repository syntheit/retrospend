/**
 * Where a Prisma client is made, for the app and for the scripts, so that none
 * prints what it was given. With `log: ["error"]` Prisma prints the message of
 * every failed call, with the call's values (a title, an address). Here a
 * failed call is one line with its name, and its error prints without values
 * wherever it ends up (safe-inspect.ts).
 */
import type { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "~prisma";
import "./safe-inspect";

/** A client on `adapter`. `verbose` also prints each statement, without its values. */
export function createPrisma(
	adapter: PrismaPg,
	{ verbose = false }: { verbose?: boolean } = {},
): PrismaClient {
	const client = new PrismaClient({
		adapter,
		log: [
			{ emit: "event", level: "error" },
			...(verbose ? (["query", "warn"] as const) : []),
		],
	});
	// The caller gets the error itself, with its code, and logs that if it must.
	client.$on("error", ({ target }) => {
		console.error(`[prisma] ${target} failed`);
	});
	return client as PrismaClient;
}
