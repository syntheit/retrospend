/**
 * A protected account never reaches server freezing of budget values
 * (budget_row_value), on real Postgres. The deny-by-default allowlists are the
 * one owner of that rule (sealed frozen values plan, decision 7): this file
 * proves it by behavior, not by reading them.
 *
 * Every tRPC procedure (from the router) and every v1 route (from the
 * contract's route table) is called with a minimal input that passes its own
 * validation (sample-input.ts reads it from the schema), so a route that needs
 * input is not stopped before it freezes. Each call gets a fresh seeded
 * account: a book and foreign-currency rows, so a freeze that is reached
 * writes rows.
 *
 * 1. Discovery, as an unprotected account: the routes whose call reaches a
 *    freezing function are found by running them, not listed by hand.
 * 2. As a protected account (seeded first, protection flipped after, as
 *    guard.pg.test.ts does), each of those routes, and every budget route and
 *    procedure whether or not discovery reached it, is refused with the stable
 *    code and freezes nothing.
 * 3. One protected account calls everything, with valid input, and nothing
 *    freezes.
 *
 * The sweeps call every route, not only the allowed ones, on purpose:
 * deleting the deny-by-default check (or allowing a route) then lets the
 * routes run and fails here, whatever the lists say.
 *
 * Freezing is observed three ways. A spy on freezeValues, freeze (the wrapper
 * plan-read, income-history and rule.service call) and runFreeze (GET
 * /sync/shares), told apart per account by book id or user id so accounts can
 * run side by side. And the rows themselves. freezeForDevice is only called
 * by runFreeze inside its own module, so a spy on it cannot fire; runFreeze
 * plus the row count cover it. A preview rolls back, so only the spy proves a
 * preview reached freezing; the rows are checked where a write commits.
 *
 * Hand-derived numbers (budget-block-test-support.ts): a USD 10 row with no
 * booked value, in an ARS book valued at blue 1,500 ARS per USD dated before
 * the row: 10 x 1,500 = ARS 15,000.00 = 1,500,000 minor, exact.
 */
import { contract, listContractRoutes } from "@retrospend/api-contract";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { problemCode } from "~/server/api/error-formatter";
import { appRouter, createCaller } from "~/server/api/root";
import { createTRPCContext } from "~/server/api/trpc";
import {
	asMobile,
	call,
	webCookieFor,
} from "~/server/api/v1/core/__tests__/harness";
import { setupInput } from "~/server/services/envelope/__tests__/pg-fixture";
import { freeze, freezeValues } from "~/server/services/envelope/load-state";
import { runFreeze } from "~/server/services/sync/budget-block";
import {
	startClock,
	stopClock,
	vector,
} from "~/server/services/sync/budget-block-test-support";
import { adminDb } from "~/test/pg-harness";
import { sampleInput } from "./sample-input";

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
	return { ...real, runFreeze: vi.fn(real.runFreeze) };
});

const spyFreezeValues = vi.mocked(freezeValues);
const spyFreeze = vi.mocked(freeze);
const spyRunFreeze = vi.mocked(runFreeze);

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

const valueRows = (bookId: string) =>
	adminDb.budgetRowValue.findMany({ where: { bookId } });

/** How many freezing calls this account has caused so far, by book id or user id. */
function freezeCalls(a: { bookId: string; userId: string }) {
	return (
		spyFreezeValues.mock.calls.filter((c) => c[1] === a.bookId).length +
		spyFreeze.mock.calls.filter((c) => c[1] === a.bookId).length +
		spyRunFreeze.mock.calls.filter((c) => c[1] === a.userId).length
	);
}

/** An account with a book and foreign rows, with protection still off. */
async function seeded() {
	const v = await vector();
	const { cookie } = await webCookieFor(v.userId);
	expect(await valueRows(v.bookId), "nothing is frozen at seed time").toEqual(
		[],
	);
	const group = await adminDb.envelopeGroup.findFirstOrThrow({
		where: { bookId: v.bookId },
	});
	const movement = await adminDb.budgetMovement.findFirstOrThrow({
		where: { bookId: v.bookId },
	});
	const card = await adminDb.assetAccount.findFirstOrThrow({
		where: { userId: v.userId },
	});
	// Setup reads the book itself; only what the account does afterwards counts.
	return {
		...v,
		cookie,
		groupId: group.id,
		cardId: card.id,
		movementId: movement.id,
		baseline: freezeCalls(v),
	};
}
type Account = Awaited<ReturnType<typeof seeded>>;
const freezesOf = (a: Account) => freezeCalls(a) - a.baseline;
/** Counts from here on: building a probe may write (an undo token needs a write). */
const rebase = (a: Account) => {
	a.baseline = freezeCalls(a);
};

/** Production order: the seed first, then the state flips (guard.pg.test.ts). */
async function protect(account: Account) {
	await owner.query(
		`UPDATE "user" SET "protectionState" = 'ON'::"ProtectionState" WHERE "id" = $1`,
		[account.userId],
	);
}

/** Runs `fn` over `items`, a few at a time. */
async function pool<T, R>(
	items: readonly T[],
	size: number,
	fn: (x: T) => Promise<R>,
) {
	const out: R[] = new Array(items.length);
	let next = 0;
	await Promise.all(
		Array.from({ length: size }, async () => {
			while (next < items.length) {
				const i = next++;
				out[i] = await fn(items[i] as T);
			}
		}),
	);
	return out;
}

// ---- every route, by name ---------------------------------------------

interface Outcome {
	/** The stable refusal code the call got, if any. */
	refusal: string | null;
	/** What each call answered, for a message when a route is not as expected. */
	detail: string;
}
type Procedures = Record<string, { _def: { inputs: unknown[] } }>;
const procedureTable = (
	appRouter as unknown as { _def: { procedures: Procedures } }
)._def.procedures;
const procedureNames = Object.keys(procedureTable).sort();
const routeTable = listContractRoutes(contract);
const routeName = (r: (typeof routeTable)[number]) => `${r.method} ${r.path}`;
const routeByName = new Map(routeTable.map((r) => [routeName(r), r]));
const inputSchemaOf = (route: (typeof routeTable)[number]) =>
	(route.procedure as unknown as { "~orpc": { inputSchema?: unknown } })[
		"~orpc"
	].inputSchema;
const isBudgetName = (name: string) =>
	name.startsWith("envelope.") || / \/budget/.test(name);

/** What a route's sample input cannot name from its schema: real ids and the setup body. */
function hintsOf(a: Account) {
	return {
		expenseId: a.unbooked,
		categoryId: a.dining,
		envelopeId: a.envelopes.Dining,
		fromEnvelopeId: a.envelopes.Dining,
		toEnvelopeId: a.envelopes.Rent,
		bookId: a.bookId,
		groupId: a.groupId,
		assetAccountId: a.cardId,
		liabilityId: a.cardId,
		accountId: a.cardId,
		movementId: a.movementId,
	};
}
/** The v1 body names money as decimal strings, the tRPC one as minor units. */
function asAmounts(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(asAmounts);
	if (value && typeof value === "object")
		return Object.fromEntries(
			Object.entries(value).map(([key, v]) =>
				key.endsWith("Minor") && typeof v === "number"
					? [
							key.slice(0, -"Minor".length),
							`${Math.trunc(v / 100)}.${String(v % 100).padStart(2, "0")}`,
						]
					: [key, asAmounts(v)],
			),
		);
	return value;
}
/**
 * An undo token comes from a real write of this account (an assignment), made
 * before the probe runs; the undo routes are then called with a token that
 * is still valid.
 */
async function realUndoToken(a: Account) {
	const route = routeByName.get("POST /budget/assign");
	if (!route) throw new Error("no POST /budget/assign");
	const sampled = sampleInput(inputSchemaOf(route), hintsOf(a));
	if (!sampled.ok) throw new Error("no input for POST /budget/assign");
	const { body } = await callRoute(a, route, sampled.input);
	return { token: (body as { undo?: string } | null)?.undo ?? "unavailable" };
}

const OVERRIDES: Record<string, (a: Account) => unknown | Promise<unknown>> = {
	"POST /budget/undo": realUndoToken,
	"POST /budget/undo/preview": realUndoToken,
	"envelope.setup": (a) => setupInput(a),
	"envelope.setupPreview": (a) => setupInput(a),
	"POST /budget/setup": (a) => asAmounts(setupInput(a)),
	"POST /budget/setup/preview": (a) => asAmounts(setupInput(a)),
};

/**
 * Routes whose input this file cannot build, each with why it cannot freeze
 * or why it does not matter. Keyed by exact name; a new one fails the test.
 */
const NO_SAMPLE: Record<string, string> = {
	"auth.resetPassword":
		"identity: a password with a strength rule, reads no ledger",
	"profile.changePassword":
		"identity: a password with a strength rule, reads no ledger",
	"POST /me/password":
		"identity: a password with a strength rule, reads no ledger",
	"PUT /profile/avatar": "identity: a picture upload, reads no ledger",
	"PUT /feedback/{id}/screenshot":
		"a file upload to a feedback row, reads no ledger",
	"POST /imports/jobs":
		"a file upload that queues a parse, which reads no budget",
	"POST /me/protection/enable":
		"key proofs for the account's own keys, reads no ledger",
};

const bearer = new Map<string, { authorization: string; uses: number }>();
let hits = 0;
async function bearerFor(a: Account) {
	let held = bearer.get(a.userId);
	if (!held || held.uses >= 200) {
		held = { ...(await asMobile(a.userId)), uses: 0 };
		bearer.set(a.userId, held);
	}
	held.uses += 1;
	return { authorization: held.authorization };
}

function queryPairs(prefix: string, value: unknown): [string, string][] {
	if (Array.isArray(value))
		return value.flatMap((v, i) => queryPairs(`${prefix}[${i}]`, v));
	if (value && typeof value === "object" && !(value instanceof Date))
		return Object.entries(value).flatMap(([k, v]) =>
			queryPairs(`${prefix}[${k}]`, v),
		);
	return [
		[prefix, value instanceof Date ? value.toISOString() : String(value)],
	];
}

type Probe = { name: string; run: () => Promise<Outcome> };

/**
 * The inputs a route is called with: the minimal valid one, and one with the
 * optional fields filled in when that differs and is valid too (a flag such as
 * budget=1 turns a read into a freezing one). None when no input can be built.
 */
async function inputsFor(
	schema: unknown,
	name: string,
	a: Account,
): Promise<unknown[]> {
	const override = OVERRIDES[name];
	if (override) return [await override(a)];
	const minimal = sampleInput(schema, hintsOf(a));
	if (!minimal.ok) return [];
	const full = sampleInput(schema, hintsOf(a), true);
	return full.ok && JSON.stringify(full.input) !== JSON.stringify(minimal.input)
		? [minimal.input, full.input]
		: [minimal.input];
}

/** The call for one route name against one account; null when no input can be built. */
async function probeFor(a: Account, name: string): Promise<Probe | null> {
	if (name in NO_SAMPLE) return null;
	const trpc = procedureTable[name];
	if (trpc) {
		const inputs = await inputsFor(trpc._def.inputs[0], name, a);
		if (inputs.length === 0) return null;
		return {
			name,
			run: async () => {
				const caller = createCaller(
					await createTRPCContext({
						headers: new Headers({ cookie: a.cookie }),
					}),
				);
				const procedure = name
					.split(".")
					.reduce(
						(node, key) => (node as Record<string, unknown>)[key],
						caller as unknown,
					);
				const refusals: (string | null)[] = [];
				const detail: string[] = [];
				for (const input of inputs) {
					try {
						await (procedure as (input?: unknown) => Promise<unknown>)(input);
						refusals.push(null);
						detail.push("ok");
					} catch (error) {
						const code =
							error && typeof error === "object" && "cause" in error
								? problemCode(error as never)
								: null;
						refusals.push(code === "protected_account" ? code : null);
						detail.push(
							`${(error as { code?: string }).code}${code ? ` ${code}` : ""}`,
						);
					}
				}
				return {
					refusal: refusals.every((r) => r) ? "protected_account" : null,
					detail: detail.join(", "),
				};
			},
		};
	}
	const route = routeByName.get(name);
	if (!route) throw new Error(`no such route: ${name}`);
	const inputs = await inputsFor(inputSchemaOf(route), name, a);
	if (inputs.length === 0) return null;
	return {
		name,
		run: async () => {
			const answers = [];
			for (const input of inputs)
				answers.push(await callRoute(a, route, input));
			return {
				refusal: answers.every((x) => x.refusal) ? "protected_account" : null,
				detail: answers.map((x) => x.detail).join(", "),
			};
		},
	};
}

async function callRoute(
	a: Account,
	route: (typeof routeTable)[number],
	input: unknown,
): Promise<{ refusal: string | null; detail: string; body: unknown }> {
	const flat = { ...((input as object | undefined) ?? {}) } as Record<
		string,
		unknown
	>;
	let path = route.path ?? "";
	for (const param of path.match(/\{[^}]+\}/g) ?? []) {
		const key = param.slice(1, -1);
		path = path.replace(param, encodeURIComponent(String(flat[key] ?? "x0")));
		delete flat[key];
	}
	const reads = route.method === "GET" || route.method === "DELETE";
	const query = reads
		? Object.entries(flat)
				.flatMap(([k, v]) => queryPairs(k, v))
				.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
				.join("&")
		: "";
	hits += 1;
	const res = await call(`${path}${query ? `?${query}` : ""}`, {
		method: route.method,
		headers: {
			...(await bearerFor(a)),
			"x-forwarded-for": `10.${(hits >> 16) & 255}.${(hits >> 8) & 255}.${hits & 255}`,
		},
		...(reads ? {} : { body: input === undefined ? {} : flat }),
		...(route.method === "GET" ? {} : { idempotent: true }),
	});
	const body = (await res.json().catch(() => null)) as { code?: string } | null;
	return {
		refusal:
			res.status === 403 && body?.code === "protected_account"
				? "protected_account"
				: null,
		body,
		detail: `${res.status}${body?.code ? ` ${body.code}` : ""}`,
	};
}

const allNames = [...procedureNames, ...routeTable.map(routeName)];

interface Discovery {
	reached: Set<string>;
	gaps: Set<string>;
	/** Budget names whose call did not reach freezing, with what they answered. */
	quiet: Map<string, string>;
}

let discovery: Promise<Discovery> | undefined;
/** Every route, as an unprotected account on its own seed, and what it reached. */
function discover() {
	discovery ??= (async () => {
		const reached = new Set<string>();
		const gaps = new Set<string>();
		const quiet = new Map<string, string>();
		await pool(allNames, 6, async (name) => {
			const twin = await seeded();
			const probe = await probeFor(twin, name);
			if (!probe) return void gaps.add(name);
			rebase(twin);
			const { detail } = await probe.run();
			if (freezesOf(twin) > 0) reached.add(name);
			else if (isBudgetName(name)) quiet.set(name, detail);
		});
		return { reached, gaps, quiet };
	})();
	return discovery;
}

/** `{ name: reason }` for several names that share one reason. */
function reason(names: readonly string[], why: string) {
	return Object.fromEntries(names.map((name) => [name, why]));
}

/**
 * Budget names that are valid calls on the seed and still never reach
 * freezing, each with why. Keyed by exact name: an entry that does start to
 * freeze, or that no longer exists, fails the test.
 */
const QUIET_BUDGET: Record<string, string> = {
	...reason(
		[
			"envelope.rules",
			"envelope.createRule",
			"envelope.updateRule",
			"envelope.reorderRules",
			"envelope.archiveRule",
			"GET /budget/rules",
			"POST /budget/rules",
			"PATCH /budget/rules/{id}",
			"DELETE /budget/rules/{id}",
			"POST /budget/rules/reorder",
		],
		"rule rows only: rule-crud.service takes no book snapshot except in applyRuleToMonth, which is not listed here",
	),
	...reason(
		[
			"envelope.pause",
			"envelope.resume",
			"envelope.dismissMigrationNotice",
			"envelope.acknowledgeMonth",
			"envelope.setGroupTarget",
			"POST /budget/pause",
			"POST /budget/resume",
			"POST /budget/migration/dismiss",
			"POST /budget/months/acknowledge",
			"GET /budget/migration",
		],
		"book, month-close and group rows only: findPersonalBook or requireBook, never loadBook",
	),
	...reason(
		[
			"envelope.monthSummary",
			"envelope.hiddenRows",
			"envelope.exportBudget",
			"GET /budget/month-summary",
			"GET /budget/hidden-rows",
			"GET /budget/export",
		],
		"reads stored rows (a closed month's summary, hidden rows, the export files) and values nothing",
	),
	...reason(
		[
			"envelope.payoffPlan",
			"envelope.payoffProject",
			"envelope.interestEstimate",
			"envelope.setDebtTerms",
			"envelope.savePayoffPlan",
			"envelope.revertPayoffPlan",
			"GET /budget/payoff-plan",
			"GET /budget/payoff-projection",
			"GET /budget/debts/{liabilityId}/interest-estimate",
		],
		"debt.service works on the payoff plan and debt terms rows through requireBook, never loadBook",
	),
	...reason(
		["envelope.setupPreset", "GET /budget/setup-preset"],
		"refuses an account that has a book; for one without a book there is no book to freeze for, and its recentSpending uses no Valuer",
	),
};

describe("an unprotected twin freezes (so the checks below can fail)", () => {
	const ROWS = [
		["tRPC envelope.getMonth (loadBook)", "envelope.getMonth"],
		["tRPC envelope.yearView (plan-read freeze)", "envelope.yearView"],
		["v1 GET /budget/month (loadBook)", "GET /budget/month"],
		["v1 GET /sync/shares?budget=1 (runFreeze)", "GET /sync/shares"],
	] as const;
	it.each(ROWS)(
		"%s writes frozen rows",
		async (_label, name) => {
			const twin = await seeded();
			const probe = await probeFor(twin, name);
			expect(probe, `a call for ${name}`).not.toBeNull();
			await probe?.run();

			expect(freezesOf(twin), "a freezing function ran").toBeGreaterThan(0);
			const rows = await valueRows(twin.bookId);
			expect(rows.length).toBeGreaterThan(0);
			const own = rows.find((r) => r.key.startsWith(twin.unbooked));
			expect(own?.minor).toBe(1_500_000n);
			expect(own?.approximate).toBe(false);
		},
		60_000,
	);

	it("finds every route that reaches freezing by running it", async () => {
		const { reached, gaps, quiet } = await discover();
		// The routes this file knows freeze today, so a sample that stopped
		// working shows here instead of as a shorter list.
		for (const name of [
			"envelope.getMonth",
			"envelope.yearView",
			"GET /budget/month",
			"GET /budget/year",
		])
			expect(reached.has(name), name).toBe(true);
		expect(reached.size).toBeGreaterThan(100);
		// A route this file could not call is named, with why.
		expect([...gaps].sort().join("\n")).toBe(
			Object.keys(NO_SAMPLE).sort().join("\n"),
		);
		// Every budget route reached freezing or says why it cannot.
		expect([...quiet.keys()].sort().join("\n")).toBe(
			Object.keys(QUIET_BUDGET).sort().join("\n"),
		);
		for (const name of Object.keys(QUIET_BUDGET))
			expect(allNames, name).toContain(name);
	}, 900_000);
});

describe("a protected account", () => {
	it("is refused every route that reaches freezing, and every budget route, with the stable code", async () => {
		const { reached } = await discover();
		const names = allNames.filter(
			(n) => reached.has(n) || (isBudgetName(n) && !(n in NO_SAMPLE)),
		);
		expect(names.length).toBeGreaterThan(100);
		const wrong: string[] = [];
		await pool(names, 6, async (name) => {
			const twin = await seeded();
			const probe = await probeFor(twin, name);
			if (!probe) return void wrong.push(`${name}: no call could be built`);
			rebase(twin);
			await protect(twin);
			const rowsBefore = (await valueRows(twin.bookId)).length;
			const { refusal } = await probe.run();
			if (refusal !== "protected_account")
				wrong.push(`${name}: not refused (${refusal})`);
			if (freezesOf(twin) > 0) wrong.push(`${name}: a freezing function ran`);
			if ((await valueRows(twin.bookId)).length !== rowsBefore)
				wrong.push(`${name}: rows were frozen`);
		});
		expect(wrong.sort()).toEqual([]);
	}, 900_000);

	it("freezes nothing when one account calls every procedure and every route with valid input", async () => {
		const account = await seeded();
		const expenses = await adminDb.expense.count({
			where: { userId: account.userId },
		});
		await protect(account);

		let refused = 0;
		for (const name of allNames) {
			const probe = await probeFor(account, name);
			if (!probe) continue;
			if ((await probe.run()).refusal) refused += 1;
		}

		expect(await valueRows(account.bookId)).toEqual([]);
		expect(freezesOf(account)).toBe(0);
		// The sweep ran and was refused almost everywhere (walk.test.ts pins
		// the exact sets); this only shows it was not an empty sweep.
		expect(refused).toBeGreaterThan(600);
		// A call that deleted the account or its rows would make the empty
		// table above mean nothing.
		expect(await adminDb.user.count({ where: { id: account.userId } })).toBe(1);
		expect(
			await adminDb.budgetBook.count({ where: { id: account.bookId } }),
		).toBe(1);
		expect(
			await adminDb.expense.count({ where: { userId: account.userId } }),
		).toBe(expenses);
	}, 900_000);
});
