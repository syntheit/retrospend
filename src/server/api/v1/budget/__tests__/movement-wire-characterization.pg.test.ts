/**
 * What a movement refusal looks like on each wire. PR0 pinned it as it was (v1
 * could not tell MONTH_CLOSED, OVER_CAP and INVALID apart, and dropped
 * availableMinor); PR1a (contract 1.19.0) added to it on purpose, changing
 * nothing that was there:
 *   - v1 sends problem+json {type, title, status, code, detail} exactly as
 *     before (`code` is bad_request, not_found or conflict, with the status it
 *     always had), plus `reason`, the engine's stable reason (budget_month_closed,
 *     budget_over_cap, ...), and `availableMinor` on a cap.
 *   - tRPC throws a TRPCError with the same status class as before; the domain
 *     EnvelopeError (code, availableMinor) rides along as `cause`, and the
 *     error formatter's `data.problem` is the same reason v1 sends.
 * Both read one map (services/envelope/refusal-map.ts); the map test at the end
 * is built from it and walks both wires.
 *
 * World as in movement-writes-characterization: Dining Left is 2_910_000
 * after assigning 10_000_000, so an OVER_CAP take back carries available
 * 2_910_000.
 */
import type { ORPCError } from "@orpc/server";
import { BUDGET_REASONS } from "@retrospend/api-contract/errors";
import {
	EnvelopeCapError,
	EnvelopeError,
	type EnvelopeErrorCode,
} from "@retrospend/domain/envelope/errors";
import { TRPCError } from "@trpc/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { errorFormatter } from "~/server/api/error-formatter";
import { envelopeRouter } from "~/server/api/routers/envelope";
import { envelopeProcedure } from "~/server/api/routers/envelope-procedure";
import { createCallerFactory, createTRPCRouter } from "~/server/api/trpc";
import { toProblem } from "~/server/api/v1/core/serve";
import { encodeProblem } from "~/server/api/v1/errors";
import { withEnvelopeErrors } from "~/server/services/api-v1/budget/serve";
import {
	seedUser,
	setupInput,
} from "~/server/services/envelope/__tests__/pg-fixture";
import { staleAsConflict } from "~/server/services/api-v1/stale";
import {
	ENVELOPE_REFUSAL,
	STALE_UNDO,
} from "~/server/services/envelope/refusal-map";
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

type V1Refusal = {
	status: number;
	code: string;
	reason: string;
	detail: string;
	availableMinor?: number;
};
type TrpcRefusal = {
	code: string;
	message: string;
	cause: { code: string; availableMinor?: number };
	/** data.problem from the error formatter: the same reason v1 sends. */
	problem: string;
};
type Pin = { v1: V1Refusal; trpc: TrpcRefusal };

/** The problem body v1 sends: exactly these keys, `reason` always, and availableMinor only on a cap. */
function v1Of(o: Outcome): V1Refusal {
	if (o.ok) throw new Error("expected a refusal");
	const available = o.body.availableMinor;
	expect(Object.keys(o.body).sort()).toEqual(
		[
			"code",
			"detail",
			"reason",
			"status",
			"title",
			"type",
			...(available === undefined ? [] : ["availableMinor"]),
		].sort(),
	);
	expect(o.body.type).toBe(`urn:retrospend:problem:${o.body.code}`);
	return {
		status: o.status,
		code: String(o.code),
		reason: String(o.body.reason),
		detail: String(o.body.detail),
		...(available === undefined ? {} : { availableMinor: available as number }),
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
		problem: b.formatted.data.problem as string,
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
			v1: {
				status: 400,
				code: "bad_request",
				reason: "budget_month_closed",
				detail: "that month has closed",
			},
			trpc: {
				code: "BAD_REQUEST",
				message: "that month has closed",
				cause: { code: "MONTH_CLOSED" },
				problem: "budget_month_closed",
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
				reason: "budget_invalid",
				detail: "money can be planned for this month and the next only",
			},
			trpc: {
				code: "BAD_REQUEST",
				message: "money can be planned for this month and the next only",
				cause: { code: "INVALID" },
				problem: "budget_invalid",
			},
		});

		// available 2_910_000: the domain error carries it, and so does each wire.
		expect(
			await both((x) => x.move(moveBody(w, "Dining", "Rent", 2_910_001))),
		).toEqual({
			v1: {
				status: 400,
				code: "bad_request",
				reason: "budget_over_cap",
				detail: "that is more than the envelope holds",
				availableMinor: 2_910_000,
			},
			trpc: {
				code: "BAD_REQUEST",
				message: "that is more than the envelope holds",
				cause: { code: "OVER_CAP", availableMinor: 2_910_000 },
				problem: "budget_over_cap",
			},
		});

		expect(
			await both((x) =>
				x.move({ ...moveBody(w, "Dining", "Rent", 1), to: ghost }),
			),
		).toEqual({
			v1: {
				status: 404,
				code: "not_found",
				reason: "budget_not_found",
				detail: "no such envelope",
			},
			trpc: {
				code: "NOT_FOUND",
				message: "no such envelope",
				cause: { code: "NOT_FOUND" },
				problem: "budget_not_found",
			},
		});

		expect(
			await both((x) => x.undo({ id: uuid(), target: { movementId: ghost } })),
		).toEqual({
			v1: {
				status: 404,
				code: "not_found",
				reason: "budget_not_found",
				detail: "nothing to undo",
			},
			trpc: {
				code: "NOT_FOUND",
				message: "nothing to undo",
				cause: { code: "NOT_FOUND" },
				problem: "budget_not_found",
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
				reason: "budget_id_reused",
				detail: "that id was already used for another change",
			},
			trpc: {
				code: "CONFLICT",
				message: "that id was already used for another change",
				cause: { code: "ID_REUSED" },
				problem: "budget_id_reused",
			},
		});

		const made = ok(await v1.assign(assignBody(w, [["Dining", 5_000]])));
		const target = { movementId: made.result.movements[0]?.id as string };
		ok(await v1.undo({ id: uuid(), target }));
		expect(await both((x) => x.undo({ id: uuid(), target }))).toEqual({
			v1: {
				status: 409,
				code: "conflict",
				reason: "budget_already_undone",
				detail: "that change was already undone",
			},
			trpc: {
				code: "CONFLICT",
				message: "that change was already undone",
				cause: { code: "ALREADY_UNDONE" },
				problem: "budget_already_undone",
			},
		});
	});

	it("INVALID has many sentences on one status: archived envelope, same place, a move that needs two envelopes", async () => {
		const sentences = async (run: (x: Wire) => Promise<Outcome>) => {
			const a = v1Of(await run(v1));
			const b = trpcOf(await run(trpc));
			expect(b.cause.code).toBe("INVALID");
			expect([a.status, a.code, a.reason, b.code, b.problem]).toEqual([
				400,
				"bad_request",
				"budget_invalid",
				"BAD_REQUEST",
				"budget_invalid",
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

	it("NO_BOOK: a user without a budget gets 404 budget_no_book, 'start a budget first'", async () => {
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
			reason: "budget_no_book",
			detail: "start a budget first",
		});
		expect(b).toEqual({
			code: "NOT_FOUND",
			message: "start a budget first",
			cause: { code: "NO_BOOK" },
			problem: "budget_no_book",
		});
	});

	it("BOOK_EXISTS: a second setup is 409 budget_book_exists on both", async () => {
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
			reason: "budget_book_exists",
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

describe("the two wires and the one map, every EnvelopeErrorCode", () => {
	/**
	 * What each code answered before the stable reason, as hand-derived facts
	 * (not read from the map): [tRPC code, HTTP status, v1 problem code]. PR1a
	 * added `reason` and changed none of these.
	 */
	const BEFORE: Record<EnvelopeErrorCode, [string, number, string]> = {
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
		// Added with envelope versions (contract 1.20.0): a stale write is a conflict; the newest-only undo keeps the 400 it always had.
		ENVELOPE_CHANGED: ["CONFLICT", 409, "conflict"],
		UNDO_NEWER_FIRST: ["BAD_REQUEST", 400, "bad_request"],
	};

	/** Every code carries 1_234; only a movement's cap (OVER_CAP here) means "the envelope holds". */
	const refusal = (code: EnvelopeErrorCode) =>
		code === "OVER_CAP"
			? new EnvelopeCapError("a sentence", 1_234)
			: new EnvelopeError(code, "a sentence", 1_234);

	const trpcMap = createTRPCRouter({
		refuse: envelopeProcedure
			.input((v: unknown) => v as { code: EnvelopeErrorCode })
			.query(({ input }) => {
				throw refusal(input.code);
			}),
	});

	/** The code a procedure refuses with, and what the web's error formatter says about it. */
	async function viaTrpc(code: EnvelopeErrorCode) {
		const s = await seedUser();
		const err = (await createCallerFactory(trpcMap)({
			session: makeSession({ id: s.user.id }),
			db: s.db,
			headers: new Headers(),
		})
			.refuse({ code })
			.catch((e: unknown) => e)) as TRPCError;
		expect(err).toBeInstanceOf(TRPCError);
		const formatted = errorFormatter({
			shape: { data: {}, message: err.message },
			error: err,
		});
		return {
			code: err.code,
			cause: err.cause,
			problem: formatted.data.problem,
		};
	}

	/** The problem v1 sends for the same engine error, through the real wrapper and mapper. */
	async function viaV1(code: EnvelopeErrorCode) {
		const wrapped = await withEnvelopeErrors(async () => {
			throw refusal(code);
		}).catch((e: unknown) => e);
		const body = encodeProblem(
			toProblem(wrapped) as ORPCError<string, unknown>,
		);
		return { trpc: (wrapped as TRPCError).code, body };
	}

	it("the map names every code once, with the tRPC code it always had, and the contract lists its reasons", () => {
		const codes = Object.keys(BEFORE).sort();
		expect(Object.keys(ENVELOPE_REFUSAL).sort()).toEqual(codes);
		const reasons = Object.values(ENVELOPE_REFUSAL).map((r) => r.reason);
		expect(new Set(reasons).size).toBe(codes.length);
		// The contract's list is the map's reasons and the stale undo's own.
		expect([...reasons, "budget_undo_stale"].sort()).toEqual(
			[...BUDGET_REASONS].sort(),
		);
		for (const [code, [trpc]] of Object.entries(BEFORE))
			expect(ENVELOPE_REFUSAL[code as EnvelopeErrorCode].trpc, code).toBe(trpc);
	});

	it.each(Object.entries(BEFORE))(
		"%s leaves both wires with the same reason, the code and status it had, and availableMinor on a cap only",
		async (code, [trpcCode, status, problemCode]) => {
			const c = code as EnvelopeErrorCode;
			const want = ENVELOPE_REFUSAL[c].reason;

			const web = await viaTrpc(c);
			expect(web.code).toBe(trpcCode);
			expect(web.cause).toMatchObject({ code: c, availableMinor: 1_234 });
			expect(web.problem).toBe(want);

			const v1 = await viaV1(c);
			expect(v1.trpc).toBe(trpcCode);
			expect([v1.body.status, v1.body.code]).toEqual([status, problemCode]);
			expect(v1.body.type).toBe(`urn:retrospend:problem:${problemCode}`);
			expect(v1.body.reason).toBe(want);
			expect(v1.body.reason).toBe(web.problem);
			expect(v1.body.availableMinor).toBe(c === "OVER_CAP" ? 1_234 : undefined);
		},
	);

	it("availableMinor leaves only with a movement's envelope cap (the book's currency), not with another OVER_CAP's amount", async () => {
		const wire = (e: EnvelopeError) =>
			encodeProblem(toProblem(e) as ORPCError<string, unknown>);
		// A forgive over what is owed carries the debt's amount in the debt's currency.
		const forgive = wire(
			new EnvelopeError("OVER_CAP", "that is more than they owe you", 3_000),
		);
		expect([forgive.status, forgive.code, forgive.reason]).toEqual([
			400,
			"bad_request",
			"budget_over_cap",
		]);
		expect(forgive).not.toHaveProperty("availableMinor");
		const cap = wire(
			new EnvelopeCapError("that is more than the envelope holds", 2_910_000),
		);
		expect([cap.reason, cap.availableMinor]).toEqual([
			"budget_over_cap",
			2_910_000,
		]);
		// The web's cause still has the forgive's amount.
		expect((await viaTrpc("OVER_CAP")).cause).toMatchObject({
			availableMinor: 1_234,
		});
	});

	it("an undo whose state moved on is still 409 conflict: INVALID has a reason of its own, the other stale codes keep theirs", async () => {
		for (const code of Object.keys(BEFORE) as EnvelopeErrorCode[]) {
			const thrown = await staleAsConflict(async () => {
				throw new EnvelopeError(code, "a sentence");
			}).catch((e: unknown) => e);
			if (!STALE_UNDO.has(code)) {
				// Not stale: left as the engine error, answered by the map as ever.
				expect(thrown, code).toBeInstanceOf(EnvelopeError);
				continue;
			}
			const body = encodeProblem(
				toProblem(thrown) as ORPCError<string, unknown>,
			);
			expect([body.status, body.code], code).toEqual([409, "conflict"]);
			expect(body.reason, code).toBe(
				code === "INVALID"
					? "budget_undo_stale"
					: ENVELOPE_REFUSAL[code].reason,
			);
		}
		// The five the stale rule has always named, and the newest-only refusal (hand-derived).
		expect([...STALE_UNDO].sort()).toEqual([
			"ALREADY_UNDONE",
			"BOOK_EXISTS",
			"BOOK_IN_USE",
			"ID_REUSED",
			"INVALID",
			"UNDO_NEWER_FIRST",
		]);
	});
});
