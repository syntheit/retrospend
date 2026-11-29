/**
 * M7 PR1a: a budget engine refusal on a route that is not a budget route.
 * Deleting an income, and undoing a recurring income's confirm, take back the
 * plan batch Use my plan wrote (plan-seam.ts undoPlan), and the engine refuses
 * that when the batch was already undone or its month closed. Before PR1a the
 * raw EnvelopeError left v1 as a 500 internal and the web as an internal error;
 * now it is the code the shared map gives it (409 conflict or 400 bad_request,
 * with the stable `reason`), and the web's data.problem is the same reason.
 * Pinned on both wires: v1 (status, code, reason) and tRPC (code, data.problem).
 */
import { randomUUID } from "node:crypto";
import { dayKey } from "@retrospend/domain/time-zone";
import { EnvelopeError } from "@retrospend/domain/envelope/errors";
import type { TRPCError } from "@trpc/server";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { errorFormatter } from "~/server/api/error-formatter";
import { wealthRouter } from "~/server/api/routers/wealth";
import { createCallerFactory } from "~/server/api/trpc";
import {
	arsUser,
	openAccount,
	seedArsRates,
	TODAY_ZONE,
} from "~/server/services/accounts/test-fixtures";
import { setupInput } from "~/server/services/envelope/__tests__/pg-fixture";
import { setupEnvelopeBook } from "~/server/services/envelope/setup.mutation";
import { forUser } from "~/server/services/preview";
import { makeSession } from "~/test/trpc-test-utils";
import {
	adminDb,
	asMobile,
	call,
	fixtureDb,
} from "../../core/__tests__/harness";

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));

type Planned = { userId: string; wallet: string; as: Record<string, string> };

/** An ARS user with an envelope book, so Use my plan assigns the income. */
async function plannedUser(): Promise<Planned> {
	const userId = (await arsUser()).user.id;
	const wallet = await openAccount(userId, "Wallet", "CASH", "ARS", 0);
	const category = (name: string) =>
		fixtureDb.category
			.create({ data: { name, color: "blue", userId } })
			.then((made) => made.id);
	await forUser(userId).apply(setupEnvelopeBook, {
		...setupInput({
			rent: await category("Rent"),
			dining: await category("Dining"),
		}),
		timeZone: "UTC",
	});
	return { userId, wallet, as: await asMobile(userId) };
}

const send = (
	method: string,
	path: string,
	body: unknown,
	headers: Record<string, string>,
) => call(path, { method, headers, body, idempotent: true });

async function problemOf(res: Response) {
	expect(res.headers.get("content-type")).toBe("application/problem+json");
	return (await res.json()) as {
		status: number;
		code: string;
		reason?: string;
		availableMinor?: number;
	};
}

/** What the tRPC side answers for a call that fails: its code, and what the error formatter adds. */
async function trpcRefusal(run: () => Promise<unknown>) {
	const err = (await run().catch((e: unknown) => e)) as TRPCError;
	expect(err.cause).toBeInstanceOf(EnvelopeError);
	const formatted = errorFormatter({
		shape: { message: err.message, data: {} },
		error: err,
	});
	return { code: err.code, problem: formatted.data.problem };
}

const wealthCaller = (p: Planned) =>
	createCallerFactory(wealthRouter)({
		session: makeSession({ id: p.userId }),
		db: fixtureDb,
		headers: new Headers({ "x-timezone": "UTC" }),
	});

beforeAll(async () => {
	await seedArsRates();
});

/** The plan batch's movements, taken back through the budget route first (ALREADY_UNDONE later). */
async function undoBatch(p: Planned, batchId: string) {
	const res = await send(
		"POST",
		"/budget/movements/undo",
		{ id: randomUUID(), target: { batchId } },
		p.as,
	);
	expect(res.status).toBe(200);
}

/** The batch's rows moved to an old month, so taking them back is refused as a closed month. */
async function closeBatchMonth(batchId: string) {
	const done = await adminDb.budgetMovement.updateMany({
		where: { batchId },
		data: { month: 202601 },
	});
	expect(done.count).toBeGreaterThan(0);
}

describe("income delete takes back a plan batch the engine refuses to undo", () => {
	const addPlanned = async (p: Planned) => {
		const res = await send(
			"POST",
			"/income",
			{
				title: "Salary",
				amount: "1000",
				currency: "ARS",
				into: p.wallet,
				usePlan: true,
			},
			p.as,
		);
		expect(res.status).toBe(201);
		const made = (await res.json()) as {
			income: { id: string; plan: { batchId: string | null } };
		};
		expect(made.income.plan.batchId).toEqual(expect.any(String));
		return {
			id: made.income.id,
			batchId: made.income.plan.batchId as string,
		};
	};

	it("ALREADY_UNDONE: v1 409 conflict budget_already_undone; tRPC CONFLICT with the same data.problem", async () => {
		const p = await plannedUser();
		const income = await addPlanned(p);
		await undoBatch(p, income.batchId);

		const del = await problemOf(
			await send("DELETE", `/income/${income.id}`, undefined, p.as),
		);
		expect([del.status, del.code, del.reason]).toEqual([
			409,
			"conflict",
			"budget_already_undone",
		]);
		expect(del.availableMinor).toBeUndefined();

		expect(
			await trpcRefusal(() =>
				wealthCaller(p).income.delete.save({ expenseId: income.id }),
			),
		).toEqual({ code: "CONFLICT", problem: "budget_already_undone" });
		// Nothing was deleted by either refusal.
		expect(await fixtureDb.expense.count({ where: { id: income.id } })).toBe(1);
	});

	it("MONTH_CLOSED: v1 400 bad_request budget_month_closed; tRPC BAD_REQUEST with the same data.problem", async () => {
		const p = await plannedUser();
		const income = await addPlanned(p);
		await closeBatchMonth(income.batchId);

		const del = await problemOf(
			await send("DELETE", `/income/${income.id}`, undefined, p.as),
		);
		expect([del.status, del.code, del.reason]).toEqual([
			400,
			"bad_request",
			"budget_month_closed",
		]);

		expect(
			await trpcRefusal(() =>
				wealthCaller(p).income.delete.save({ expenseId: income.id }),
			),
		).toEqual({ code: "BAD_REQUEST", problem: "budget_month_closed" });
		expect(await fixtureDb.expense.count({ where: { id: income.id } })).toBe(1);
	});
});

describe("undoing a recurring income's confirm takes back a plan batch the engine refuses to undo", () => {
	const confirmPlanned = async (p: Planned) => {
		const made = await send(
			"POST",
			"/recurring",
			{
				name: "Pay",
				amount: "1000",
				currency: "ARS",
				frequency: "MONTHLY",
				// The person's own today: income is due by its UTC day read against
				// today in the saved zone (utc_day), so the UTC date is tomorrow
				// for them in the evening west of UTC and the confirm is not due.
				nextDueDate: dayKey(new Date(), TODAY_ZONE),
				direction: "in",
			},
			p.as,
		);
		expect(made.status).toBe(201);
		const item = (await made.json()) as { id: string };
		const res = await send(
			"POST",
			`/recurring/${item.id}/confirm`,
			{ usePlan: true },
			p.as,
		);
		expect(res.status).toBe(200);
		const done = (await res.json()) as {
			confirmed: { expenseId: string };
			undo: string;
		};
		const row = await fixtureDb.expense.findUniqueOrThrow({
			where: { id: done.confirmed.expenseId },
		});
		expect(row.planBatchId).toEqual(expect.any(String));
		return {
			expenseId: row.id,
			batchId: row.planBatchId as string,
			undo: done.undo,
		};
	};

	it("ALREADY_UNDONE: v1 409 conflict budget_already_undone; tRPC CONFLICT with the same data.problem", async () => {
		const p = await plannedUser();
		const confirm = await confirmPlanned(p);
		await undoBatch(p, confirm.batchId);

		const undo = await problemOf(
			await send("POST", "/recurring/undo", { token: confirm.undo }, p.as),
		);
		expect([undo.status, undo.code, undo.reason]).toEqual([
			409,
			"conflict",
			"budget_already_undone",
		]);
		expect(
			await trpcRefusal(() =>
				wealthCaller(p).income.unconfirmRecurring.save({
					expenseId: confirm.expenseId,
				}),
			),
		).toEqual({ code: "CONFLICT", problem: "budget_already_undone" });
		expect(
			await fixtureDb.expense.count({ where: { id: confirm.expenseId } }),
		).toBe(1);
	});

	it("MONTH_CLOSED: v1 400 bad_request budget_month_closed; tRPC BAD_REQUEST with the same data.problem", async () => {
		const p = await plannedUser();
		const confirm = await confirmPlanned(p);
		await closeBatchMonth(confirm.batchId);

		const undo = await problemOf(
			await send("POST", "/recurring/undo", { token: confirm.undo }, p.as),
		);
		expect([undo.status, undo.code, undo.reason]).toEqual([
			400,
			"bad_request",
			"budget_month_closed",
		]);
		expect(
			await trpcRefusal(() =>
				wealthCaller(p).income.unconfirmRecurring.save({
					expenseId: confirm.expenseId,
				}),
			),
		).toEqual({ code: "BAD_REQUEST", problem: "budget_month_closed" });
	});
});
