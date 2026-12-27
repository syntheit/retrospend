/**
 * What a refused query leaves in the log (doors 6 and 7 of the review of
 * 2026-12-27), on Postgres, with everything that reaches stdout and stderr.
 */
import { randomUUID } from "node:crypto";
import { inspect } from "node:util";
import { ORPCError } from "@orpc/server";
import { PrismaPg } from "@prisma/adapter-pg";
import { getTRPCErrorFromUnknown, TRPCError } from "@trpc/server";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { superUrl } from "~/test/pg-harness";
import type { PrismaClient } from "~prisma";
import { describeError } from "./error-code";
import { createPrisma } from "./prisma-client";

/** A database error inside another, as the app, tRPC, oRPC and Promise.any make them. */
const WRAPS = (error: Error) => [
	new Error(`wrapped: ${error.message}`, { cause: error }),
	new TRPCError({
		code: "INTERNAL_SERVER_ERROR",
		message: error.message,
		cause: error,
	}),
	new Error("page", { cause: getTRPCErrorFromUnknown(error) }),
	new ORPCError("internal", { message: error.message, cause: error }),
	new AggregateError([new Error("other"), error], error.message),
	Object.assign(new Error(error.message), { reason: error }),
];
const SECRETS = ["Zoraida", "zoraida@secret.example", "4242.42", "98765"];
const row = () => ({
	id: randomUUID(),
	name: "Zoraida Secreta",
	email: "zoraida@secret.example",
	username: `z${randomUUID().slice(0, 8)}`,
	monthlyIncome: "4242.42",
});

describe("a refused query", () => {
	let pool: Pool;
	let db: PrismaClient;
	beforeAll(() => {
		pool = new Pool({ connectionString: superUrl() });
		db = createPrisma(new PrismaPg(pool));
	});
	afterAll(async () => {
		await db.user.deleteMany({ where: { email: SECRETS[1] } });
		await db.$disconnect();
		await pool.end().catch(() => undefined);
	});

	/** What the call throws, and all it printed. */
	async function refused(run: () => Promise<unknown>) {
		const printed: string[] = [];
		const keep = (...args: unknown[]) => {
			printed.push(
				args.map((a) => (typeof a === "string" ? a : inspect(a))).join(" "),
			);
			return true;
		};
		const spies = [
			...(["log", "info", "warn", "error"] as const).map((m) =>
				vi.spyOn(console, m).mockImplementation(keep),
			),
			vi.spyOn(process.stdout, "write").mockImplementation(keep as never),
			vi.spyOn(process.stderr, "write").mockImplementation(keep as never),
		];
		try {
			const error = await run().then(
				() => null,
				(e: unknown) => e,
			);
			expect(error).toBeInstanceOf(Error);
			return { error, printed: printed.join("\n") };
		} finally {
			for (const spy of spies) spy.mockRestore();
		}
	}
	const holdsNoSecret = (text: string) => {
		for (const secret of SECRETS) expect(text).not.toContain(secret);
	};

	const CASES: Record<
		string,
		{ run: () => Promise<unknown>; carries: string; says: string[] }
	> = {
		"by a CHECK, whose detail is the whole row": {
			run: async () => {
				await db.$executeRaw`ALTER TABLE "user" ADD CONSTRAINT "no_zoraida" CHECK ("name" <> 'Zoraida Secreta') NOT VALID`;
				try {
					return await db.user.create({ data: row() });
				} finally {
					await db.$executeRaw`ALTER TABLE "user" DROP CONSTRAINT "no_zoraida"`;
				}
			},
			carries: "4242.42",
			says: ["23514", "user", "no_zoraida"],
		},
		"by a unique key": {
			run: async () => {
				await db.user.create({ data: row() });
				return db.user.create({ data: row() });
			},
			carries: "zoraida@secret.example",
			says: ["P2002", "User", "user_email_key"],
		},
		"before it is sent, for an argument": {
			run: () =>
				db.user.create({ data: { ...row(), isActive: "98765" as never } }),
			carries: "98765",
			says: ["PrismaClientValidationError"],
		},
		"by a cast in raw SQL": {
			run: () => db.$queryRaw`SELECT ${"Zoraida"}::text::int`,
			carries: "Zoraida",
			says: ["P2010", "22P02"],
		},
		"by pg itself": {
			run: () => pool.query("SELECT 'Zoraida'::int"),
			carries: "Zoraida",
			says: ["22P02"],
		},
	};
	for (const [how, { run, carries, says }] of Object.entries(CASES))
		it(`${how}: is named in the log, and nothing in it is`, async () => {
			const { error, printed } = await refused(run);
			// The error does carry the value: this is what the log must not show.
			const { message, meta, detail } = error as {
				message: string;
				meta?: unknown;
				detail?: string;
			};
			if (carries !== "zoraida@secret.example")
				expect(JSON.stringify([message, meta, detail])).toContain(carries);
			holdsNoSecret(printed);
			const line = describeError(error);
			holdsNoSecret(line);
			for (const part of says) expect(line.split("\n")[0]).toContain(part);
			expect(line).toMatch(/\n {4}at /);
			// Printed whole, by code that is not ours, alone or as a cause.
			holdsNoSecret(inspect(error, { depth: 10 }));
			for (const wrapped of WRAPS(error as Error)) {
				const text = inspect(wrapped, { depth: 10 });
				holdsNoSecret(text);
				for (const part of says) expect(text).toContain(part);
			}
			expect(inspect(error)).toContain(says[0] as string);
		});

	it("prints any other error as always, message, cause and fields", () => {
		const cause = Object.assign(new RangeError("too far"), { limit: 7 });
		const text = inspect(new Error("Sign in to convert", { cause }));
		expect(text).toMatch(/^Error: Sign in to convert\n {4}at /);
		expect(text).toContain("RangeError: too far");
		expect(text).toContain("limit: 7");
	});

	it("leaves one line of Prisma's own, with the call's name", async () => {
		const { printed } = await refused(() =>
			db.user.create({ data: { ...row(), isActive: "98765" as never } }),
		);
		expect(printed).toMatch(/^\[prisma\] \S*user\.create\S* failed$/);
	});
});
