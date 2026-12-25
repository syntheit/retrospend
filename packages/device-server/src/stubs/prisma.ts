/**
 * `~prisma` with no client in it: the enums and the values and errors services
 * use. Prisma's own code, from the package its server runtime takes them from,
 * so a Decimal is the same Decimal on both sides.
 */
import {
	Decimal,
	empty,
	join,
	PrismaClientKnownRequestError,
	PrismaClientUnknownRequestError,
	PrismaClientValidationError,
	raw,
	Sql,
} from "@prisma/client/runtime/client";
import {
	AnyNull,
	DbNull,
	JsonNull,
	ModelName,
	TransactionIsolationLevel,
} from "../../../../generated/prisma/internal/prismaNamespaceBrowser";

export * from "../../../../generated/prisma/enums";

export const Prisma = {
	AnyNull,
	DbNull,
	Decimal,
	empty,
	join,
	JsonNull,
	ModelName,
	PrismaClientKnownRequestError,
	PrismaClientUnknownRequestError,
	PrismaClientValidationError,
	raw,
	sql: (strings: readonly string[], ...values: unknown[]) =>
		new Sql(strings, values),
	TransactionIsolationLevel,
};
