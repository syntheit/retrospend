import type { ORPCError } from "@orpc/server";
import { TRPCError } from "@trpc/server";
import { describe, expect, it } from "vitest";
import { PreviewBusyError } from "~/server/services/preview/busy";
import { Prisma } from "~prisma";
import { encodeProblem } from "../../errors";
import { toProblem } from "../serve";

const encoded = (error: unknown) =>
	encodeProblem(toProblem(error) as ORPCError<string, unknown>);
const driverError = (code: string, cause: Record<string, unknown>) =>
	new Prisma.PrismaClientKnownRequestError("failed", {
		code,
		clientVersion: "test",
		meta: { driverAdapterError: { cause } },
	});
const deadlock = driverError("P2010", { originalCode: "40P01" });

describe("a write that lost to somebody else's as problem+json", () => {
	it.each([
		["a deadlock", deadlock],
		["a snapshot too old", driverError("P2010", { originalCode: "40001" })],
		[
			"a category that is gone since",
			driverError("P2003", {
				constraint: { index: "split_participant_categoryId_fkey" },
			}),
		],
	])("%s is 503 busy: the same request can be sent again", (_what, error) => {
		expect(encoded(error)).toMatchObject({ status: 503, code: "busy" });
		expect(
			encoded(new TRPCError({ code: "INTERNAL_SERVER_ERROR", cause: error })),
		).toMatchObject({ status: 503, code: "busy" });
	});

	it("a preview keeps its own code", () => {
		expect(encoded(new PreviewBusyError({ cause: deadlock }))).toMatchObject({
			code: "preview_busy",
		});
	});

	it("another foreign key stays a server fault", () => {
		const error = driverError("P2003", {
			constraint: { index: "expense_userId_fkey" },
		});
		expect(toProblem(error)).toBe(error);
	});
});
