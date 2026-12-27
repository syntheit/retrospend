/**
 * How an error prints where the code that prints it is not ours: Next's line
 * about an uncaught error of a page or a server action, better-auth's logger.
 * A refused query carries the row or the call's values, and whatever wraps it
 * often copies its message (a TRPCError does). So an error that is one, or has
 * one anywhere under it, prints as `describeError` says it: names, codes and
 * the place. Every other error prints as always.
 *
 * Importing this turns it on. prisma-client.ts does, so nothing can hold a
 * database error without it.
 */
import { type InspectOptionsStylized, inspect } from "node:util";
import { DatabaseError } from "pg";
import { describeError, errorsIn } from "~/server/error-code";
import { Prisma } from "~prisma";

const FROM_THE_DATABASE = [
	Prisma.PrismaClientKnownRequestError,
	Prisma.PrismaClientUnknownRequestError,
	Prisma.PrismaClientValidationError,
	Prisma.PrismaClientInitializationError,
	Prisma.PrismaClientRustPanicError,
	DatabaseError,
];

const holdsDatabaseError = (error: Error) =>
	errorsIn(error).some((e) =>
		FROM_THE_DATABASE.some((kind) => e instanceof kind),
	);

type Printer = (
	this: Error,
	depth: number,
	options: InspectOptionsStylized,
	print: typeof inspect,
) => unknown;

/** Next prints errors its own way (it maps their stacks), by the same symbol. */
let others = (Error.prototype as { [inspect.custom]?: Printer })[
	inspect.custom
];

const printed: Printer = function (depth, options, print) {
	if (holdsDatabaseError(this)) return describeError(this);
	return others
		? others.call(this, depth, options, print)
		: print(this, { ...options, customInspect: false });
};

// Not a plain value: whoever sets a way of their own after this, as Next does
// when it starts, gets it for every other error and does not take ours away.
Object.defineProperty(Error.prototype, inspect.custom, {
	configurable: true,
	get: () => printed,
	set(this: object, way: Printer | undefined) {
		if (this === Error.prototype) others = way;
		else
			Object.defineProperty(this, inspect.custom, {
				configurable: true,
				writable: true,
				value: way,
			});
	},
});
