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
 * 2. As a protected account (seeded first, then turned on through the real
 *    route: exported, sealed, uploaded and committed), each of those routes,
 *    and every budget route and procedure whether or not discovery reached it,
 *    is refused with the stable code and freezes nothing.
 * 3. The routes about shared costs are the exception (SHARED_ANSWERED, each by
 *    name): they answer a protected account, and an unprotected one freezes
 *    through them. Turning protection on deleted the budget, so there is no
 *    book to load. Each is called with an account of its own, and a story uses
 *    them for real: no freezing function runs, no frozen value is read, and no
 *    row of any budget table is written.
 * 4. One protected account calls everything, with valid input, and nothing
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
import { randomUUID } from "node:crypto";
import { request as httpsRequest } from "node:https";
import { contract, listContractRoutes } from "@retrospend/api-contract";
import {
	SEALED_TABLES,
	type SealedTable,
} from "@retrospend/api-contract/protection-inventory";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { env } from "~/env";
import { problemCode } from "~/server/api/error-formatter";
import { appRouter, createCaller } from "~/server/api/root";
import { createTRPCContext } from "~/server/api/trpc";
import {
	asMobile,
	call,
	webCookieFor,
} from "~/server/api/v1/core/__tests__/harness";
import {
	digest,
	exportAll,
	newPhone,
	turnOn,
	upload,
} from "~/server/api/v1/protection/__tests__/switch-phone";
import { setupInput } from "~/server/services/envelope/__tests__/pg-fixture";
import {
	freeze,
	freezeValues,
	frozenValues,
} from "~/server/services/envelope/load-state";
import {
	addKeys,
	cleanUpKeys,
} from "~/server/services/protection/switch-test-support";
import { enabledTransports, pushConfig } from "~/server/services/push/config";
import { runFreeze } from "~/server/services/sync/budget-block";
import {
	startClock,
	stopClock,
	vector,
} from "~/server/services/sync/budget-block-test-support";
import { adminDb, fixtureDb } from "~/test/pg-harness";
import { endsWithProtectionOff } from "~/test/protected-accounts";
import { sampleInput } from "./sample-input";

endsWithProtectionOff();

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));

vi.mock("~/env", async (importOriginal) => {
	const { env: real } = await importOriginal<typeof import("~/env")>();
	return {
		env: new Proxy(real, {
			get: (target, key) =>
				key === "ADVANCED_PROTECTION_ENABLED" || Reflect.get(target, key),
		}),
	};
});

// Nothing may leave the machine: with valid inputs on every route, a sample
// could register a push device or a webhook, or reach a service URL. The push
// senders are off without their settings and the webhook and push workers do
// not run in a test process; this makes it a failure, not an assumption.
// fetch is replaced in beforeAll; the node http, https and http2 clients
// (webhooks, web push and APNs send through them) are replaced here.
const outbound = vi.hoisted(() => {
	const seen = { fetchHosts: [] as string[], clients: [] as string[] };
	const blockClient = (name: string) => () => {
		seen.clients.push(name);
		throw new Error("outbound traffic is blocked in this test");
	};
	return { ...seen, blockClient };
});
vi.mock("node:http", async (importOriginal) => {
	const real = await importOriginal<Record<string, unknown>>();
	const blocked = outbound.blockClient("node:http");
	return {
		...real,
		request: blocked,
		get: blocked,
		default: { ...(real.default as object), request: blocked, get: blocked },
	};
});
vi.mock("node:https", async (importOriginal) => {
	const real = await importOriginal<Record<string, unknown>>();
	const blocked = outbound.blockClient("node:https");
	return {
		...real,
		request: blocked,
		get: blocked,
		default: { ...(real.default as object), request: blocked, get: blocked },
	};
});
vi.mock("node:http2", async (importOriginal) => {
	const real = await importOriginal<Record<string, unknown>>();
	const blocked = outbound.blockClient("node:http2");
	return {
		...real,
		connect: blocked,
		default: { ...(real.default as object), connect: blocked },
	};
});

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
		frozenValues: vi.fn(real.frozenValues),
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
const spyFrozenValues = vi.mocked(frozenValues);

let owner: Client;
beforeAll(async () => {
	vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
		const url =
			typeof input === "string"
				? input
				: input instanceof URL
					? input.href
					: input.url;
		outbound.fetchHosts.push(new URL(url).hostname);
		throw new TypeError("outbound traffic is blocked in this test");
	});
	await startClock();
	owner = new Client({ connectionString: process.env.DATABASE_URL });
	await owner.connect();
});
afterAll(async () => {
	vi.unstubAllGlobals();
	await owner.end();
	await cleanUpKeys();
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
const frozenReads = (bookId: string) =>
	spyFrozenValues.mock.calls.filter((c) => c[1] === bookId).length;
/** Counts from here on: building a probe may write (an undo token needs a write). */
const rebase = (a: Account) => {
	a.baseline = freezeCalls(a);
};

/** Turns protection on as a phone does, through the real routes, and signs in again. */
async function protect(account: Account) {
	const { userId, bookId } = account;
	await addKeys(userId);
	const phone = await newPhone(userId);
	const rows = await exportAll(phone);
	await upload(phone, rows);
	const answer = await turnOn(phone, await digest(rows));
	expect(answer.status, await answer.clone().text()).toBe(200);
	// The commit ended every other session.
	account.cookie = (await webCookieFor(userId)).cookie;
	bearer.delete(userId);
	const user = await adminDb.user.findUniqueOrThrow({ where: { id: userId } });
	expect(user.protectionState).toBe("ON");
	expect(await adminDb.budgetBook.count({ where: { id: bookId } })).toBe(0);
}

/** Every table a budget is kept in, read from the inventory. */
const BUDGET_TABLES = Object.values<SealedTable>(SEALED_TABLES).flatMap((t) =>
	t.owner === "user" ? [] : [t.table],
);
/** The rows of the whole database in each of them: nothing else runs beside this file. */
const budgetRows = async () =>
	Object.fromEntries(
		await Promise.all(
			[...BUDGET_TABLES, "budget_dirty"].map(async (table) => {
				const { rows } = await owner.query(
					`SELECT count(*)::int AS n FROM "${table}"`,
				);
				return [table, rows[0].n] as const;
			}),
		),
	);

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
	"profile.moveSignIn":
		"identity: a credential text the sample cannot make, reads no ledger",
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
 * Budget names whose call, on this seed, did not reach freezing, each with
 * what is known. "Traced" means read in the code; "not reached" means only
 * that the call answered on this seed without freezing. This list is
 * anti-shrink bookkeeping, not a safety claim: the second sweep below refuses
 * every budget name whether it is listed or not, and an entry that does start
 * to freeze, or that no longer exists, fails the first test.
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
		"traced: rule-crud.service.ts list, create, update, reorder and archive take no book snapshot; only applyRuleToMonth does, and it is not listed",
	),
	...reason(
		[
			"envelope.pause",
			"envelope.resume",
			"POST /budget/pause",
			"POST /budget/resume",
		],
		"traced: style.service.ts pauseBook and resumeBook go through lockedBook (findPersonalBook and the book lock), then one book update; no loadBook",
	),
	...reason(
		["envelope.acknowledgeMonth", "POST /budget/months/acknowledge"],
		"traced: summary.service.ts acknowledgeMonth reads the book and its month_close row; it does not call ensureMonthsClosed, which can reach loadBook through closeAndRevise (month-close.service.ts:167). The call was answered not found on this seed",
	),
	...reason(
		["envelope.setGroupTarget"],
		"traced: group.service.ts setGroupTarget uses requireBook and the group row; no loadBook",
	),
	...reason(
		[
			"envelope.dismissMigrationNotice",
			"GET /budget/migration",
			"POST /budget/migration/dismiss",
		],
		"not reached on this seed: answered ok without freezing; not traced to the end. The legacy migration verifies through loadBook (legacy-migrate.service.ts:329), and a seed that needs it was not built",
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
		"not reached on this seed: answered ok without freezing. envelope-export.ts and hidden-rows.ts were traced (no loadBook or freeze); the month summary was not traced beyond its own rows, and a seed with a closed month was not built",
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
		"traced for debt.service.ts: it imports no loadBook or freeze and works through requireBook on the plan and terms rows; the read-only projections answered ok without freezing and were not traced further",
	),
	...reason(
		["envelope.setupPreset", "GET /budget/setup-preset"],
		"not reached on this seed: answered 409 because a book exists. With no book there is no book to freeze for; its recentSpending was not traced",
	),
};

/**
 * The routes about shared costs that answer a protected account although an
 * unprotected one freezes values through them: saving or previewing one
 * measures the caller's budget. Turning protection on deletes the budget, and
 * the database refuses a new one, so for these there is no book to measure. A
 * route that is answered and is not here, or is here and is refused, fails.
 */
const SHARED_ANSWERED: readonly string[] = [
	"DELETE /shared-expenses/{id}",
	"POST /budget/forgive",
	"POST /budget/forgive/preview",
	"POST /budget/unforgive",
	"POST /payments",
	"POST /payments/preview",
	"POST /shared-expenses",
	"POST /shared-expenses/preview",
	"POST /shared-expenses/{id}/accept",
	"POST /shared-expenses/{id}/accept/preview",
	"POST /shared-expenses/{id}/delete/preview",
	"POST /shared-expenses/{id}/preview",
	"POST /shared-expenses/{id}/reject",
	"POST /shared-expenses/{id}/reject/preview",
	"PUT /shared-expenses/{id}",
];

// Timeouts are 2.5 times what the slowest of `pnpm test:pg` and
// `pnpm test:pg:sealed` took with the two running side by side on one
// Postgres (each 425 s for the file): discovery 121 s, the per-route protected
// pass 41 s, the one-account sweep 250 s, a twin 1.4 s.
describe("the outbound guard", () => {
	it("catches fetch, https and http2 calls, so the check at the end can fail", async () => {
		await expect(fetch("https://example.com/x")).rejects.toThrow("blocked");
		expect(() => httpsRequest("https://example.com/x")).toThrow("blocked");
		expect(outbound.fetchHosts).toEqual(["example.com"]);
		expect(outbound.clients).toEqual(["node:https"]);
		outbound.fetchHosts.length = 0;
		outbound.clients.length = 0;
	});
});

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
	}, 360_000);
});

describe("a protected account", () => {
	/** The names of 2 above. */
	async function budgetNames() {
		const { reached } = await discover();
		return allNames.filter(
			(n) => reached.has(n) || (isBudgetName(n) && !(n in NO_SAMPLE)),
		);
	}

	it("is refused every route that reaches freezing, and every budget route, with the stable code", async () => {
		const names = (await budgetNames()).filter(
			(n) => !SHARED_ANSWERED.includes(n),
		);
		expect(names.length).toBeGreaterThan(100);
		const wrong: string[] = [];
		// Six accounts share the names: a refused call changes nothing, so the next
		// one finds the account as the first did, and each call is still counted
		// alone. Every call is built first, while the account may still write.
		const size = 6;
		await pool([...Array(size).keys()], size, async (worker) => {
			const twin = await seeded();
			const probes: Probe[] = [];
			for (const name of names.filter((_, i) => i % size === worker)) {
				const probe = await probeFor(twin, name);
				if (probe) probes.push(probe);
				else wrong.push(`${name}: no call could be built`);
			}
			await protect(twin);
			for (const { name, run } of probes) {
				rebase(twin);
				const { refusal, detail } = await run();
				if (refusal !== "protected_account")
					wrong.push(`${name}: not refused (${detail})`);
				if (freezesOf(twin) > 0) wrong.push(`${name}: a freezing function ran`);
				if ((await valueRows(twin.bookId)).length > 0)
					wrong.push(`${name}: rows were frozen`);
			}
		});
		expect(wrong.sort()).toEqual([]);
	}, 240_000);

	it("is answered by the shared cost routes only, and each freezes and reads nothing", async () => {
		const names = await budgetNames();
		for (const name of SHARED_ANSWERED) expect(names, name).toContain(name);
		const wrong: string[] = [];
		await pool(SHARED_ANSWERED, 6, async (name) => {
			const twin = await seeded();
			const probe = await probeFor(twin, name);
			if (!probe) return void wrong.push(`${name}: no call could be built`);
			await protect(twin);
			rebase(twin);
			const readsBefore = frozenReads(twin.bookId);
			const { refusal } = await probe.run();
			if (refusal) wrong.push(`${name}: refused, so it is not one of these`);
			if (freezesOf(twin) > 0) wrong.push(`${name}: a freezing function ran`);
			if (frozenReads(twin.bookId) !== readsBefore)
				wrong.push(`${name}: frozen values were read`);
			if ((await valueRows(twin.bookId)).length > 0)
				wrong.push(`${name}: rows were frozen`);
		});
		expect(wrong.sort()).toEqual([]);
	}, 240_000);

	it("uses every shared cost route for real and writes no row of any budget, its own or one it is a member of", async () => {
		const ann = await seeded();
		const other = await seeded();
		const usd = (amount: string) => ({
			id: randomUUID(),
			participant: { type: "shadow", id: ann.bobShadow },
			amount,
			currency: "USD",
			envelopeId: null as string | null,
		});
		const used = new Set<string>();
		const send = async (name: string, path: string, body: object = {}) => {
			used.add(name);
			const method = name.split(" ")[0] as string;
			const res = await call(path, {
				method,
				headers: await bearerFor(ann),
				body,
				idempotent: true,
			});
			const text = await res.text();
			expect(res.status, `${name}: ${text}`).toBeLessThan(300);
			return JSON.parse(text);
		};
		// Let go before protection, charged to an envelope: its undo token outlives the book.
		const old = await send("POST /budget/forgive", "/budget/forgive", {
			...usd("1.00"),
			envelopeId: ann.envelopes.Dining,
		});
		expect(old.result.charged).not.toBeNull();
		expect((await valueRows(ann.bookId)).length).toBeGreaterThan(0);
		used.clear();

		await protect(ann);
		// Turning on refuses a budget with another member (turn-on.pg.test.ts), and
		// no screen makes one. A member of somebody else's budget has none of their own.
		await adminDb.budgetMember.create({
			data: { bookId: other.bookId, userId: ann.userId, role: "EDITOR" },
		});

		const before = await budgetRows();
		rebase(ann);
		rebase(other);
		const reads = spyFrozenValues.mock.calls.length;
		await send("POST /budget/undo", "/budget/undo", { token: old.undo });

		const gone = usd("2.00");
		const dry = await send(
			"POST /budget/forgive/preview",
			"/budget/forgive/preview",
			gone,
		);
		expect(dry.changes.length).toBeGreaterThan(0);
		const forgiven = await send(
			"POST /budget/forgive",
			"/budget/forgive",
			gone,
		);
		expect(forgiven.result.charged).toBeNull();
		await send("POST /budget/unforgive", "/budget/unforgive", {
			paymentId: gone.id,
		});

		const paid = {
			person: { type: "shadow", id: ann.bobShadow },
			direction: "incoming",
			amount: "5.00",
			currency: "USD",
		};
		await send("POST /payments/preview", "/payments/preview", paid);
		await send("POST /payments", "/payments", paid);

		const me = { type: "user", id: ann.userId };
		const them = { type: "user", id: other.userId };
		const dinner = {
			description: "Dinner",
			amount: "30.00",
			currency: "USD",
			date: "2026-11-12",
			paidBy: me,
			splitMode: "EQUAL",
			splitWith: [me, { type: "shadow", id: ann.bobShadow }],
		};
		const shared = "/shared-expenses";
		await send(`POST ${shared}/preview`, `${shared}/preview`, dinner);
		const { id } = await send(`POST ${shared}`, shared, dinner);
		const edit = { ...dinner, amount: "40.00" };
		const at = `${shared}/{id}`;
		await send(`POST ${at}/preview`, `${shared}/${id}/preview`, edit);
		await send(`PUT ${at}`, `${shared}/${id}`, edit);
		const all = { confirmUnsettled: true };
		await send(
			`POST ${at}/delete/preview`,
			`${shared}/${id}/delete/preview`,
			all,
		);
		await send(`DELETE ${at}`, `${shared}/${id}`, all);
		for (const answer of ["accept", "reject"]) {
			const theirs = await fixtureDb.sharedTransaction.create({
				data: {
					description: "Their dinner",
					amount: "30",
					currency: "USD",
					date: new Date("2026-11-11T15:00:00Z"),
					paidByType: "user",
					paidById: other.userId,
					createdByType: "user",
					createdById: other.userId,
					splitParticipants: {
						create: [me, them].map((p) => ({
							participantType: "user" as const,
							participantId: p.id,
							shareAmount: "15",
							verificationStatus: "PENDING" as const,
						})),
					},
				},
			});
			const path = `${shared}/${theirs.id}/${answer}`;
			await send(`POST ${at}/${answer}/preview`, `${path}/preview`);
			await send(`POST ${at}/${answer}`, path);
		}

		expect(SHARED_ANSWERED.filter((name) => !used.has(name))).toEqual([]);
		expect(freezesOf(ann)).toBe(0);
		expect(freezesOf(other), "the budget Ann is a member of").toBe(0);
		expect(spyFrozenValues.mock.calls.length, "frozen values read").toBe(reads);
		expect(await budgetRows()).toEqual({
			...before,
			// The other person's own share of the two dinners marks their month.
			budget_dirty: expect.any(Number),
		});
	}, 120_000);

	it("freezes nothing when one account calls every procedure and every route with valid input", async () => {
		const account = await seeded();
		await protect(account);
		rebase(account);
		const before = await budgetRows();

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
		// Not one row in any budget table: this account's, or a new book's.
		expect(await budgetRows()).toEqual(before);
		// A call that deleted the account, or took its protection off, would make
		// that mean nothing.
		expect(
			await adminDb.user.findUnique({
				where: { id: account.userId },
				select: { protectionState: true },
			}),
		).toEqual({ protectionState: "ON" });
	}, 640_000);
});

describe("outbound traffic", () => {
	it("has no push sender configured in this environment", () => {
		expect(enabledTransports(pushConfig())).toEqual([]);
	});

	it("never tried to leave the machine across every sweep above", () => {
		// The sidecar's own address is the one a route may try (the health
		// checks); the stub refused it too, so it never connected.
		const own = new Set([
			"localhost",
			"127.0.0.1",
			"[::1]",
			new URL(env.SIDECAR_URL).hostname,
		]);
		expect(outbound.clients).toEqual([]);
		expect(outbound.fetchHosts.filter((host) => !own.has(host))).toEqual([]);
	});
});
