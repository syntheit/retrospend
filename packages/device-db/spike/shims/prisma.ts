// @ts-nocheck: throwaway spike code (docs/roadmap/e2ee-plan-2026-12-24.md).
import * as rt from "@prisma/client-runtime-utils";
import * as ns from "../../../../generated/prisma/internal/prismaNamespaceBrowser";
export * from "../../../../generated/prisma/enums";
const { sql, join, empty, raw, Decimal, DbNull, JsonNull, AnyNull, NullTypes } = rt as any;
export const Prisma = {
	sql, join, empty, raw, Decimal, DbNull, JsonNull, AnyNull, NullTypes,
	ModelName: ns.ModelName,
	TransactionIsolationLevel: ns.TransactionIsolationLevel,
	PrismaClientKnownRequestError: rt.PrismaClientKnownRequestError,
	PrismaClientUnknownRequestError: rt.PrismaClientUnknownRequestError,
	PrismaClientValidationError: rt.PrismaClientValidationError,
};
export class PrismaClient { constructor() { throw new Error("No PrismaClient on a device"); } }
