/**
 * Where a Prisma client is made, for the app and for the scripts, so that none
 * prints what it was given. With `log: ["error"]` Prisma prints the message of
 * every failed call, with the call's values (a title, an address); and any
 * console.error of one of its errors, or of pg's, prints Postgres' detail,
 * which holds the row. Here a failed call is one line with its name, and those
 * errors print as describeError says them, also where the code that logs is
 * not ours: Next's own line about an uncaught error, and better-auth's logger.
 */
import { inspect } from "node:util";
import type { PrismaPg } from "@prisma/adapter-pg";
import { DatabaseError } from "pg";
import { describeError } from "~/server/error-code";
import { Prisma, PrismaClient } from "~prisma";

for (const { prototype } of [
	Prisma.PrismaClientKnownRequestError,
	Prisma.PrismaClientUnknownRequestError,
	Prisma.PrismaClientValidationError,
	Prisma.PrismaClientInitializationError,
	Prisma.PrismaClientRustPanicError,
	DatabaseError,
])
	Object.defineProperty(prototype, inspect.custom, {
		configurable: true,
		value(this: Error) {
			return describeError(this);
		},
	});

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
