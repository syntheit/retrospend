/**
 * M7 PR0: what a movement refusal looks like on each wire today. Pinned as-is
 * so the PR that adds a stable `code` (and availableMinor) to the problem body
 * has to update this file on purpose.
 *
 * Today (serve.ts in services/api-v1/budget and envelope-procedure.ts each
 * hold a copy of one map):
 *   - v1 sends problem+json {type, title, status, code, detail}. MONTH_CLOSED,
 *     OVER_CAP and INVALID are all 400 bad_request, ID_REUSED and
 *     ALREADY_UNDONE are both 409 conflict, NO_BOOK and NOT_FOUND are 404
 *     not_found. The domain code and OVER_CAP's availableMinor are not in the
 *     body: a client can tell them apart only by the sentence.
 *   - tRPC throws a TRPCError with the same status class; the domain
 *     EnvelopeError (code, availableMinor) rides along as `cause`, and the
 *     error formatter adds `data.problem`, which is null for all of these.
 *
 * World as in movement-writes-characterization: Dining Left is 2_910_000
 * after assigning 10_000_000, so an OVER_CAP take back carries available
 * 2_910_000.
 */
import {
	EnvelopeError,
	type EnvelopeErrorCode,
} from "@retrospend/domain/envelope/errors";
import { TRPCError } from "@trpc/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { envelopeRouter } from "~/server/api/routers/envelope";
import { envelopeProcedure } from "~/server/api/routers/envelope-procedure";
import { createCallerFactory, createTRPCRouter } from "~/server/api/trpc";
import { toProblem } from "~/server/api/v1/core/serve";
import { withEnvelopeErrors } from "~/server/services/api-v1/budget/serve";
import {
	seedUser,
	setupInput,
} from "~/server/services/envelope/__tests__/pg-fixture";
import { makeSession } from "~/test/trpc-test-utils";
import { asMobile, call } from "../../core/__tests__/harness";
import { mobileFrom, toV1 } from "./fixtures";
import {
	arsWorld,
	assignBody,
	installRates,
	moveBody,
	type Outcome,
	trpcWire,
	uuid,
	v1Wire,
	type Wire,
	type World,
} from "./movement-characterization-fixture";

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));

beforeAll(async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	await installRates();
});
afterAll(() => {
	vi.useRealTimers();
});

const ok = (o: Outcome) => {
	if (!o.ok) throw new Error(`refused: ${o.status} ${JSON.stringify(o.body)}`);
	return o;
};
const ghost = "00000000-0000-4000-8000-000000000000";

type V1Refusal = { status: number; code: string; detail: string };
type TrpcRefusal = {
	code: string;
	message: string;
	cause: { code: string; availableMinor?: number };
	/** data.problem from the error formatter. */
	problem: null;
};
type Pin = { v1: V1Refusal; trpc: TrpcRefusal };

/** The problem body v1 sends: exactly these keys, nothing about the domain code or availableMinor. */
function v1Of(o: Outcome): V1Refusal {
	if (o.ok) throw new Error("expected a refusal");
	expect(Object.keys(o.body).sort()).toEqual([
		"code",
		"detail",
		"status",
		"title",
		"type",
	]);
	expect(o.body.type).toBe(`urn:retrospend:problem:${o.body.code}`);
	return {
		status: o.status,
		code: String(o.code),
		detail: String(o.body.detail),
	};
}
function trpcOf(o: Outcome): TrpcRefusal {
	if (o.ok) throw new Error("expected a refusal");
	const b = o.body as {
		message: string;
		cause: { code: string; availableMinor?: number };
		formatted: { data: { problem: unknown } };
	};
	return {
		code: o.code,
		message: b.message,
		cause:
			b.cause.availableMinor === undefined ? { code: b.cause.code } : b.cause,
		problem: b.formatted.data.problem as null,
	};
}

describe("a refusal on each wire, from the real routes", () => {
	let w: World;
	let v1: Wire;
	let trpc: Wire;

	beforeAll(async () => {
		w = await arsWorld();
		v1 = v1Wire(w, mobileFrom("198.51.100.230"));
		trpc = trpcWire(w);
	});

	/** Runs one refusal on both transports against the same world state. */
	async function both(run: (wire: Wire) => Promise<Outcome>): Promise<Pin> {
		const a = await run(v1);
		const b = await run(trpc);
		return { v1: v1Of(a), trpc: trpcOf(b) };
	}

	it("MONTH_CLOSED, INVALID (too far), OVER_CAP, NOT_FOUND, ID_REUSED and ALREADY_UNDONE", async () => {
		ok(await v1.assign(assignBody(w, [["Dining", 10_000_000]])));

		expect(
			await both((x) =>
				x.assign(assignBody(w, [["Dining", 1]], { month: 202610 })),
			),
		).toEqual({
			v1: { status: 400, code: "bad_request", detail: "that month has closed" },
			trpc: {
				code: "BAD_REQUEST",
				message: "that month has closed",
				cause: { code: "MONTH_CLOSED" },
				problem: null,
			},
		});

		expect(
			await both((x) =>
				x.assign(assignBody(w, [["Dining", 1]], { month: 202701 })),
			),
		).toEqual({
			v1: {
				status: 400,
				code: "bad_request",
				detail: "money can be planned for this month and the next only",
			},
			trpc: {
				code: "BAD_REQUEST",
				message: "money can be planned for this month and the next only",
				cause: { code: "INVALID" },
				problem: null,
			},
		});

		// available 2_910_000: the domain error carries it, the wire does not.
		expect(
			await both((x) => x.move(moveBody(w, "Dining", "Rent", 2_910_001))),
		).toEqual({
			v1: {
				status: 400,
				code: "bad_request",
				detail: "that is more than the envelope holds",
			},
			trpc: {
				code: "BAD_REQUEST",
				message: "that is more than the envelope holds",
				cause: { code: "OVER_CAP", availableMinor: 2_910_000 },
				problem: null,
			},
		});

		expect(
			await both((x) =>
				x.move({ ...moveBody(w, "Dining", "Rent", 1), to: ghost }),
			),
		).toEqual({
			v1: { status: 404, code: "not_found", detail: "no such envelope" },
			trpc: {
				code: "NOT_FOUND",
				message: "no such envelope",
				cause: { code: "NOT_FOUND" },
				problem: null,
			},
		});

		expect(
			await both((x) => x.undo({ id: uuid(), target: { movementId: ghost } })),
		).toEqual({
			v1: { status: 404, code: "not_found", detail: "nothing to undo" },
			trpc: {
				code: "NOT_FOUND",
				message: "nothing to undo",
				cause: { code: "NOT_FOUND" },
				problem: null,
			},
		});

		const used = assignBody(w, [["Rent", 1_000]]);
		ok(await v1.assign(used));
		expect(
			await both((x) =>
				x.assign({
					...used,
					items: used.items.map((i) => ({ ...i, amountMinor: 2_000 })),
				}),
			),
		).toEqual({
			v1: {
				status: 409,
				code: "conflict",
				detail: "that id was already used for another change",
			},
			trpc: {
				code: "CONFLICT",
				message: "that id was already used for another change",
				cause: { code: "ID_REUSED" },
				problem: null,
			},
		});

		const made = ok(await v1.assign(assignBody(w, [["Dining", 5_000]])));
		const target = { movementId: made.result.movements[0]?.id as string };
		ok(await v1.undo({ id: uuid(), target }));
		expect(await both((x) => x.undo({ id: uuid(), target }))).toEqual({
			v1: {
				status: 409,
				code: "conflict",
				detail: "that change was already undone",
			},
			trpc: {
				code: "CONFLICT",
				message: "that change was already undone",
				cause: { code: "ALREADY_UNDONE" },
				problem: null,
			},
		});
	});

	it("INVALID has many sentences on one status: archived envelope, same place, a move that needs two envelopes", async () => {
		const sentences = async (run: (x: Wire) => Promise<Outcome>) => {
			const a = v1Of(await run(v1));
			const b = trpcOf(await run(trpc));
			expect(b.cause.code).toBe("INVALID");
			expect([a.status, a.code, b.code]).toEqual([
				400,
				"bad_request",
				"BAD_REQUEST",
			]);
			expect(b.message).toBe(a.detail);
			return a.detail;
		};
		expect(
			await sentences((x) => x.move(moveBody(w, "Dining", "Dining", 1))),
		).toBe("pick two different places");
		expect(
			await sentences((x) => x.move(moveBody(w, null, "Dining", 1, "MOVE"))),
		).toBe("move runs between two envelopes");
		expect(
			await sentences((x) =>
				x.move(moveBody(w, "Dining", "Rent", 1, "UNASSIGN")),
			),
		).toBe("take back moves money from an envelope to the pool");
		expect(
			await sentences((x) => x.move(moveBody(w, "Dining", null, 1, "COVER"))),
		).toBe("cover moves money into an envelope");
	});

	it("NO_BOOK: a user without a budget gets 404 not_found, 'start a budget first'", async () => {
		const s = await seedUser();
		const bare: World = {
			userId: s.user.id,
			bookId: "",
			ids: { Dining: ghost },
			names: new Map(),
			db: s.db,
		};
		const body = assignBody(bare, [["Dining", 1_000]]);
		const a = v1Of(
			await v1Wire(bare, mobileFrom("198.51.100.231")).assign(body),
		);
		const b = trpcOf(await trpcWire(bare).assign(body));
		expect(a).toEqual({
			status: 404,
			code: "not_found",
			detail: "start a budget first",
		});
		expect(b).toEqual({
			code: "NOT_FOUND",
			message: "start a budget first",
			cause: { code: "NO_BOOK" },
			problem: null,
		});
	});

	it("BOOK_EXISTS: a second setup is 409 conflict on both", async () => {
		const s = await seedUser();
		const input = { ...setupInput(s), timeZone: "UTC" };
		const headers = await asMobile(s.user.id);
		const first = await call("/budget/setup", {
			method: "POST",
			headers,
			body: toV1(input),
			idempotent: true,
		});
		expect(first.status).toBe(201);
		const second = await call("/budget/setup", {
			method: "POST",
			headers,
			body: toV1(input),
			idempotent: true,
		});
		expect(second.status).toBe(409);
		const body = (await second.json()) as Record<string, unknown>;
		expect(body).toMatchObject({
			status: 409,
			code: "conflict",
			detail: "you already have a budget",
		});
		const router = createCallerFactory(envelopeRouter)({
			session: makeSession({ id: s.user.id }),
			db: s.db,
			headers: new Headers({ "x-timezone": "UTC" }),
		});
		await expect(router.setup(setupInput(s))).rejects.toMatchObject({
			code: "CONFLICT",
			message: "you already have a budget",
			cause: { code: "BOOK_EXISTS" },
		});
	});
});

describe("the two maps, every EnvelopeErrorCode", () => {
	/** [tRPC code, v1 status, v1 problem code], typed so a new domain code fails to compile until it is pinned. */
	const TODAY: Record<EnvelopeErrorCode, [string, number, string]> = {
		NO_BOOK: ["NOT_FOUND", 404, "not_found"],
		BOOK_EXISTS: ["CONFLICT", 409, "conflict"],
		MONTH_CLOSED: ["BAD_REQUEST", 400, "bad_request"],
		OVER_CAP: ["BAD_REQUEST", 400, "bad_request"],
		INVALID: ["BAD_REQUEST", 400, "bad_request"],
		NOT_FOUND: ["NOT_FOUND", 404, "not_found"],
		ID_REUSED: ["CONFLICT", 409, "conflict"],
		ALREADY_UNDONE: ["CONFLICT", 409, "conflict"],
		DRAFT_OPEN: ["CONFLICT", 409, "conflict"],
		BOOK_IN_USE: ["CONFLICT", 409, "conflict"],
	};

	const trpcMap = createTRPCRouter({
		refuse: envelopeProcedure
			.input((v: unknown) => v as { code: EnvelopeErrorCode })
			.query(({ input }) => {
				throw new EnvelopeError(input.code, "a sentence", 1_234);
			}),
	});

	it.each(Object.entries(TODAY))(
		"%s",
		async (code, [trpcCode, status, problemCode]) => {
			const c = code as EnvelopeErrorCode;
			// The web's map (envelope-procedure.ts).
			const s = await seedUser();
			const err = await createCallerFactory(trpcMap)({
				session: makeSession({ id: s.user.id }),
				db: s.db,
				headers: new Headers(),
			})
				.refuse({ code: c })
				.catch((e: unknown) => e);
			expect(err).toBeInstanceOf(TRPCError);
			expect((err as TRPCError).code).toBe(trpcCode);
			expect((err as TRPCError).cause).toMatchObject({
				code: c,
				availableMinor: 1_234,
			});

			// v1's own copy of the map (services/api-v1/budget/serve.ts), then the problem it becomes.
			const wrapped = await withEnvelopeErrors(async () => {
				throw new EnvelopeError(c, "a sentence", 1_234);
			}).catch((e: unknown) => e);
			expect((wrapped as TRPCError).code).toBe(trpcCode);
			const problem = toProblem(wrapped) as {
				status: number;
				code: string;
				data?: unknown;
			};
			expect([problem.status, problem.code]).toEqual([status, problemCode]);
			// No extras: availableMinor is dropped on the way out.
			expect(problem.data).toEqual({});
		},
	);
});
