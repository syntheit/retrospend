/**
 * A protected account never reaches server freezing of budget values
 * (budget_row_value), on real Postgres. The deny-by-default allowlists are the
 * one owner of that rule (sealed frozen values plan, decision 7): this file
 * proves it by behavior, not by reading them.
 *
 * Every tRPC procedure (from the router) and every v1 route (from the
 * contract's route table) is called as an account with protection on. The
 * account is seeded before protection with a book and foreign-currency rows,
 * so a freeze that is reached writes rows. Nothing may freeze: no row in
 * budget_row_value and no call of any freezing function. The same calls as an
 * unprotected twin do freeze, so the assertions can fail.
 *
 * The sweep calls every route, not only the allowed ones, on purpose: deleting
 * the deny-by-default check (or allowing a budget route) then lets the budget
 * routes run and fails the sweep here, whatever the lists say.
 *
 * Hand-derived numbers (budget-block-test-support.ts): a USD 10 row with no
 * booked value, in an ARS book valued at blue 1,500 ARS per USD dated before
 * the row: 10 x 1,500 = ARS 15,000.00 = 1,500,000 minor, exact.
 */
import { contract, listContractRoutes } from "@retrospend/api-contract";
import { Client } from "pg";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { problemCode } from "~/server/api/error-formatter";
import { appRouter, createCaller } from "~/server/api/root";
import { createTRPCContext } from "~/server/api/trpc";
import {
	asMobile,
	call,
	webCookieFor,
} from "~/server/api/v1/core/__tests__/harness";
import { freeze, freezeValues } from "~/server/services/envelope/load-state";
import {
	freezeForDevice,
	runFreeze,
} from "~/server/services/sync/budget-block";
import {
	startClock,
	stopClock,
	vector,
} from "~/server/services/sync/budget-block-test-support";
import { adminDb } from "~/test/pg-harness";

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));

// The real functions, watched. A call of the wrapper counts even when it has
// nothing to write, so a reach is caught before it depends on the data.
vi.mock("~/server/services/envelope/load-state", async (importOriginal) => {
	const real =
		await importOriginal<
			typeof import("~/server/services/envelope/load-state")
		>();
	return {
		...real,
		freezeValues: vi.fn(real.freezeValues),
		freeze: vi.fn(real.freeze),
	};
});
vi.mock("~/server/services/sync/budget-block", async (importOriginal) => {
	const real =
		await importOriginal<
			typeof import("~/server/services/sync/budget-block")
		>();
	return {
		...real,
		runFreeze: vi.fn(real.runFreeze),
		freezeForDevice: vi.fn(real.freezeForDevice),
	};
});

const spies = {
	freezeValues: vi.mocked(freezeValues),
	freeze: vi.mocked(freeze),
	runFreeze: vi.mocked(runFreeze),
	freezeForDevice: vi.mocked(freezeForDevice),
};
const freezeCalls = () =>
	Object.fromEntries(
		Object.entries(spies).map(([name, spy]) => [name, spy.mock.calls.length]),
	);
const NO_FREEZE_CALLS = {
	freezeValues: 0,
	freeze: 0,
	runFreeze: 0,
	freezeForDevice: 0,
};

let owner: Client;
beforeAll(async () => {
	await startClock();
	owner = new Client({ connectionString: process.env.DATABASE_URL });
	await owner.connect();
});
afterAll(async () => {
	await owner.end();
	await stopClock();
});
beforeEach(() => {
	for (const spy of Object.values(spies)) spy.mockClear();
});

/** An account with a book and foreign rows, with protection still off. */
async function seeded() {
	const v = await vector();
	const { cookie } = await webCookieFor(v.userId);
	expect(await valueRows(v.bookId), "nothing is frozen at seed time").toEqual(
		[],
	);
	// Setup reads the book itself; only what the account does afterwards counts.
	for (const spy of Object.values(spies)) spy.mockClear();
	return { ...v, cookie };
}
type Account = Awaited<ReturnType<typeof seeded>>;

/** Production order: the seed first, then the state flips (guard.pg.test.ts). */
async function protect(account: Account) {
	await owner.query(
		`UPDATE "user" SET "protectionState" = 'ON'::"ProtectionState" WHERE "id" = $1`,
		[account.userId],
	);
}

const valueRows = (bookId: string) =>
	adminDb.budgetRowValue.findMany({ where: { bookId } });

const procedures = Object.keys(
	(appRouter as unknown as { _def: { procedures: object } })._def.procedures,
).sort();
const routes = listContractRoutes(contract);
const v1Path = (path: string) => path.replace(/\{[^}]+\}/g, "x0");

const callers = new Map<string, ReturnType<typeof createCaller>>();
/** The tRPC caller a browser request builds: the real context from the cookie, made once. */
async function callerFor(account: Account) {
	let caller = callers.get(account.userId);
	if (!caller) {
		caller = createCaller(
			await createTRPCContext({
				headers: new Headers({ cookie: account.cookie }),
			}),
		);
		callers.set(account.userId, caller);
	}
	return caller;
}

/** One tRPC call by path with the given input; the outcome is a refusal code or null. */
async function trpcCall(
	account: Account,
	path: string,
	input?: unknown,
): Promise<{ refused: string | null; failed: boolean }> {
	const caller = await callerFor(account);
	const procedure = path
		.split(".")
		.reduce(
			(node, key) => (node as Record<string, unknown>)[key],
			caller as unknown,
		);
	try {
		await (procedure as (input?: unknown) => Promise<unknown>)(input);
		return { refused: null, failed: false };
	} catch (error) {
		const code =
			error && typeof error === "object" && "cause" in error
				? problemCode(error as never)
				: null;
		return {
			refused: code === "protected_account" ? code : null,
			failed: true,
		};
	}
}

let hits = 0;
const bearers = new Map<
	string,
	{ headers: { authorization: string }; uses: number }
>();
/** A bearer session, replaced every 200 calls so the per-token limit is never used up. */
async function bearerFor(account: Account) {
	let held = bearers.get(account.userId);
	if (!held || held.uses >= 200) {
		held = { headers: await asMobile(account.userId), uses: 0 };
		bearers.set(account.userId, held);
	}
	held.uses += 1;
	return held.headers;
}

/** One v1 call. Its own address, so no per-address limit is ever used up. */
async function v1Call(
	account: Account,
	method: string,
	path: string,
): Promise<{ status: number; code: string | null }> {
	hits += 1;
	const res = await call(path, {
		method,
		headers: {
			...(await bearerFor(account)),
			"x-forwarded-for": `10.${(hits >> 16) & 255}.${(hits >> 8) & 255}.${hits & 255}`,
		},
	});
	const body = (await res.json().catch(() => null)) as { code?: string } | null;
	return { status: res.status, code: body?.code ?? null };
}

/** The entry points with inputs that really read the budget, one per freezing path. */
const ENTRY_POINTS = [
	{
		name: "tRPC envelope.getMonth (loadBook)",
		spy: "freezeValues",
		run: (a: Account) => trpcCall(a, "envelope.getMonth", {}),
	},
	{
		name: "tRPC envelope.yearView (plan-read freeze)",
		spy: "freeze",
		run: (a: Account) => trpcCall(a, "envelope.yearView", {}),
	},
	{
		name: "v1 GET /budget/month (loadBook)",
		spy: "freezeValues",
		run: (a: Account) => v1Call(a, "GET", "/budget/month"),
	},
	{
		name: "v1 GET /sync/shares?budget=1 (runFreeze)",
		spy: "runFreeze",
		run: (a: Account) => v1Call(a, "GET", "/sync/shares?budget=1"),
	},
] as const;

/** Everything a signed-in account can reach, most specific calls first. */
async function callEverything(account: Account) {
	for (const entry of ENTRY_POINTS) await entry.run(account);
	const refusedProcedures: string[] = [];
	for (const path of procedures)
		if ((await trpcCall(account, path)).refused) refusedProcedures.push(path);
	const refusedRoutes: string[] = [];
	for (const route of routes) {
		const key = `${route.method} ${route.path}`;
		const { code } = await v1Call(
			account,
			route.method,
			v1Path(route.path ?? ""),
		);
		if (code === "protected_account") refusedRoutes.push(key);
	}
	return { refusedProcedures, refusedRoutes };
}

describe("an unprotected twin freezes (so the checks below can fail)", () => {
	it.each(ENTRY_POINTS)("$name writes frozen rows", async (entry) => {
		const twin = await seeded();
		const before = freezeCalls();
		expect(before).toEqual(NO_FREEZE_CALLS);

		await entry.run(twin);

		expect(freezeCalls()[entry.spy], `${entry.spy} ran`).toBeGreaterThan(0);
		const rows = await valueRows(twin.bookId);
		expect(rows.length).toBeGreaterThan(0);
		const own = rows.find((r) => r.key.startsWith(twin.unbooked));
		expect(own?.minor).toBe(1_500_000n);
		expect(own?.approximate).toBe(false);
	});
});

describe("a protected account", () => {
	it("freezes nothing when it calls every procedure and every route", async () => {
		const account = await seeded();
		const expenses = await adminDb.expense.count({
			where: { userId: account.userId },
		});
		await protect(account);

		const { refusedProcedures, refusedRoutes } = await callEverything(account);

		expect(await valueRows(account.bookId)).toEqual([]);
		expect(freezeCalls()).toEqual(NO_FREEZE_CALLS);

		// The sweep ran and was refused almost everywhere (walk.test.ts pins
		// the exact sets); these counts only show it was not an empty sweep.
		expect(refusedProcedures.length).toBeGreaterThan(300);
		expect(refusedRoutes.length).toBeGreaterThan(300);

		// A call that deleted the account or its rows would make the empty
		// table above mean nothing.
		expect(await adminDb.user.count({ where: { id: account.userId } })).toBe(1);
		expect(
			await adminDb.budgetBook.count({ where: { id: account.bookId } }),
		).toBe(1);
		expect(
			await adminDb.expense.count({ where: { userId: account.userId } }),
		).toBe(expenses);
	}, 600_000);

	it("is refused every freezing entry point with the stable code", async () => {
		const account = await seeded();
		await protect(account);

		const budgetProcedures = procedures.filter((p) =>
			p.startsWith("envelope."),
		);
		const budgetRoutes = routes.filter((r) => r.path?.startsWith("/budget"));
		expect(budgetProcedures.length).toBeGreaterThan(80);
		expect(budgetRoutes.length).toBeGreaterThan(80);

		const wrong: string[] = [];
		for (const path of budgetProcedures) {
			const { refused } = await trpcCall(account, path);
			if (refused !== "protected_account") wrong.push(`trpc ${path}`);
		}
		for (const route of budgetRoutes) {
			const { status, code } = await v1Call(
				account,
				route.method,
				v1Path(route.path ?? ""),
			);
			if (status !== 403 || code !== "protected_account")
				wrong.push(`${route.method} ${route.path} -> ${status} ${code}`);
		}
		for (const query of ["", "?budget=1"]) {
			const { status, code } = await v1Call(
				account,
				"GET",
				`/sync/shares${query}`,
			);
			if (status !== 403 || code !== "protected_account")
				wrong.push(`GET /sync/shares${query} -> ${status} ${code}`);
		}
		for (const entry of ENTRY_POINTS) {
			const outcome = await entry.run(account);
			const refused =
				"refused" in outcome
					? outcome.refused === "protected_account"
					: outcome.status === 403 && outcome.code === "protected_account";
			if (!refused) wrong.push(entry.name);
		}

		expect(wrong).toEqual([]);
		expect(await valueRows(account.bookId)).toEqual([]);
		expect(freezeCalls()).toEqual(NO_FREEZE_CALLS);
	}, 600_000);
});
