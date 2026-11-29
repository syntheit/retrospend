/**
 * The device's envelope edits (packages/engine/src/envelope-edit-local.ts:
 * set a target, rename, regroup) against the server's, on a real Postgres.
 * Each step runs through the real v1 route, and through the engine on a
 * device store read back from the same database as it was before the route;
 * then
 *   - the envelope rows must be equal on every column the engine keeps (the
 *     version included: the device's placeholder follows the server's count),
 *   - the answer must be equal to v1's, and to hand-derived values,
 *   - the figures an edit can move, and the month's verdict and bills need,
 *     must read the same on both sides,
 *   - a refusal must carry the server's words and its stable reason, in the
 *     server's order, and write nothing on either side.
 *
 * The worlds are the PR0 ones (movement-characterization-fixture.ts): ARS home
 * with blue 1 USD = 1,545 ARS, clock 2026-11-14T15:00Z (Buenos Aires), the month
 * starting on the 5th, starting money ARS 1,000,000.00 all Not planned yet
 * (100_000_000), Rent (Bills) Monthly 500.00 set aside, Dining (Spending)
 * Monthly 200.00 refill, Spending is Everything else. Amounts below are minor
 * units of the book currency (ARS cents, JPY yen, KWD fils).
 *
 * By hand (PR0 notes of slice-device-envelope-edits.md): this month's need of a
 * Bills envelope is what "Bills: X still needed" sums:
 *   Bill 12,000.00 due Dec 20:        2 months left, ceil(1_200_000 / 2) = 600_000
 *   Bill following a 3,000.00 template due Dec 20:  ceil(300_000 / 2) = 150_000
 *   Bill following a card minimum 5,000.00 due Nov 20: 1 month, 500_000
 *   Savings 50,000.00 by Apr 20 2027: 6 months, ceil(5_000_000 / 6) = 833_334
 *   no target: 0
 * and the start month of a target is the book's current month (202611).
 */
import { BUDGET_REASON_OF } from "@retrospend/api-contract/errors";
import { EnvelopeError } from "@retrospend/domain/envelope/errors";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mobileFrom, uuid } from "~/server/api/v1/budget/__tests__/fixtures";
import {
	arsWorld,
	installRates,
	NOW,
	type World,
} from "~/server/api/v1/budget/__tests__/movement-characterization-fixture";
import { call } from "~/server/api/v1/core/__tests__/harness";
import {
	setTargetMutation,
	updateEnvelopeMutation,
} from "~/server/services/envelope/crud.mutation";
import { getMonth } from "~/server/services/envelope/read.service";
import { engineStoreOf } from "~/test/engine-store";
import { deviceReadFrom, expectSame, serverRead } from "~/test/parity/compare";
import { adminDb, fixtureDb } from "~/test/pg-harness";
import { Prisma } from "~prisma";
// The root app does not depend on the engine package; its cases are plain data and code.
import { deviceMonthView } from "../../../../packages/engine/src/budget-figures";
import {
	type EnvelopeOp,
	envelopePlanOf,
} from "../../../../packages/engine/src/device/envelope-book";
import { differingEnvelopeRows } from "../../../../packages/engine/src/envelope-conformance";
import {
	ENVELOPE_EDIT_FIGURES,
	ENVELOPE_SET_TARGET_MUTATION,
	ENVELOPE_UPDATE_MUTATION,
} from "../../../../packages/engine/src/envelope-mutations";
import { sameValue } from "../../../../packages/engine/src/equal";
import { LocalDb } from "../../../../packages/engine/src/local-db";
import { MovementBodyError } from "../../../../packages/engine/src/movement-kit";

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));

beforeAll(async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	await installRates();
	// The setup of a book in another currency needs a rate for its starting balance.
	const date = new Date("2026-10-01T00:00:00.000Z");
	for (const [currency, rate] of [
		["JPY", "150"],
		["KWD", "0.3"],
	] as const)
		await adminDb.exchangeRate.upsert({
			where: { date_currency_type: { date, currency, type: "official" } },
			create: { date, currency, type: "official", rate },
			update: { rate },
		});
});
afterAll(() => {
	vi.useRealTimers();
});

const GHOST = "00000000-0000-4000-8000-000000000000";

/** What a step can name: the envelopes and groups by name, and what the world made. */
interface Ctx {
	w: World;
	currency: string;
	/** Group ids by name (Bills, Spending). */
	groups: Record<string, string>;
	/** Rows the vector's prepare made (a template, a debt), by name. */
	made: Record<string, string>;
	/** The version of an envelope now, from the database. */
	version(name: string): Promise<number>;
}

type Target = NonNullable<
	Extract<EnvelopeOp, { kind: "setTarget" }>["body"]["target"]
>;

type Expectation =
	| {
			/** Fields the device's answer must hold (a partial match, hand-derived). */
			answer?: Record<string, unknown>;
			/** The version the envelope has after, relative to the one before: always 1 for an edit that writes. */
			bump?: 0 | 1;
			/** The month's bills need and verdict state after, by hand. */
			bills?: { billsShort: number; state: string };
			/** Columns of the stored row after, by hand. */
			stored?: { envelope: string; row: Record<string, unknown> };
	  }
	| {
			refuse: {
				code: EnvelopeErrorCodeText;
				/** The words, held to the server's too. */
				message?: string;
			};
	  }
	| {
			/** The route's own schema or digit check refuses it: both sides refuse; the digits' words are held equal. */
			body: { message?: string };
	  }
	| {
			/** Left to the server by design: the device answers online (or "Sync first"), the server answers `serverRefuses`. */
			online: "categories" | "reference_unknown";
			serverRefuses?: EnvelopeErrorCodeText;
	  };

type EnvelopeErrorCodeText = EnvelopeError["code"];

interface Step {
	now?: string;
	/** Runs on the database before the step, after the device store is not yet read. */
	before?: (c: Ctx) => Promise<void>;
	op: (c: Ctx) => Promise<EnvelopeOp> | EnvelopeOp;
	expect: Expectation;
}

interface Vector {
	name: string;
	world: Parameters<typeof arsWorld>[0];
	prepare?: (c: Ctx) => Promise<void>;
	steps: Step[];
}

const id = (c: Ctx, name: string) => c.w.ids[name] as string;

const setTarget =
	(
		envelope: string,
		kind: "MONTHLY" | "BILL" | "SAVINGS" | "NONE",
		target: (c: Ctx) => Target | null,
		o: {
			expectedVersion?: (c: Ctx) => Promise<number> | number;
			id?: string;
		} = {},
	) =>
	async (c: Ctx): Promise<EnvelopeOp> => ({
		kind: "setTarget",
		body: {
			id: o.id ?? uuid(),
			envelopeId: id(c, envelope),
			kind,
			target: target(c),
			...(o.expectedVersion
				? { expectedVersion: await o.expectedVersion(c) }
				: {}),
		},
	});

const monthly = (
	amount: string,
	o: {
		mode?: "REFILL" | "SET_ASIDE";
		cadence?: "MONTH" | "WEEK";
		currency?: string;
	} = {},
): Target => ({
	kind: "MONTHLY",
	amount,
	mode: o.mode ?? "REFILL",
	cadence: o.cadence ?? "MONTH",
	...(o.currency ? { currency: o.currency } : {}),
});

const update =
	(
		envelope: string,
		o: {
			name?: string;
			groupId?: (c: Ctx) => string | null;
			categoryIds?: string[];
			expectedVersion?: (c: Ctx) => Promise<number> | number;
			id?: string;
		},
	) =>
	async (c: Ctx): Promise<EnvelopeOp> => ({
		kind: "updateEnvelope",
		body: {
			id: o.id ?? uuid(),
			envelopeId: id(c, envelope),
			...(o.name !== undefined ? { name: o.name } : {}),
			...(o.groupId ? { groupId: o.groupId(c) } : {}),
			...(o.categoryIds ? { categoryIds: o.categoryIds } : {}),
			...(o.expectedVersion
				? { expectedVersion: await o.expectedVersion(c) }
				: {}),
		},
	});

const ars = (minor: number, currency = "ARS") => ({ minor, currency });

/** A stored target as set-target answers it: unset columns are null, the mode and cadence defaults stay. */
const snap = (o: Record<string, unknown> = {}) => ({
	kind: "NONE",
	targetAmount: null,
	targetCurrency: null,
	targetMode: "REFILL",
	targetCadence: "MONTH",
	targetMonthlyAmount: null,
	targetDueDate: null,
	targetRepeat: null,
	targetTemplateId: null,
	targetLiabilityId: null,
	targetStartMonth: null,
	...o,
});

const RENT_AT_SETUP = snap({
	kind: "MONTHLY",
	targetAmount: "500",
	targetMode: "SET_ASIDE",
	targetStartMonth: 202611,
});

/** The recurring expense and the debts the target vectors follow. */
async function makeReferences(c: Ctx) {
	const template = await fixtureDb.recurringTemplate.create({
		data: {
			userId: c.w.userId,
			name: "Rent",
			amount: "3000",
			currency: "ARS",
			frequency: "MONTHLY",
			nextDueDate: new Date("2026-12-20T15:00:00Z"),
			autoPay: false,
		},
	});
	const weekly = await fixtureDb.recurringTemplate.create({
		data: {
			userId: c.w.userId,
			name: "Gym",
			amount: "10",
			currency: "ARS",
			frequency: "WEEKLY",
			nextDueDate: new Date("2026-12-20T15:00:00Z"),
			autoPay: false,
		},
	});
	const income = await fixtureDb.recurringTemplate.create({
		data: {
			userId: c.w.userId,
			name: "Pay",
			amount: "10",
			currency: "ARS",
			frequency: "MONTHLY",
			direction: "IN",
			nextDueDate: new Date("2026-12-20T15:00:00Z"),
			autoPay: false,
		},
	});
	const visa = await fixtureDb.assetAccount.create({
		data: {
			userId: c.w.userId,
			name: "Visa",
			type: "LIABILITY_CREDIT_CARD",
			currency: "ARS",
			balance: new Prisma.Decimal("20000"),
			minimumPayment: new Prisma.Decimal("5000"),
			dueDate: 20,
		},
	});
	const cash = await fixtureDb.assetAccount.create({
		data: {
			userId: c.w.userId,
			name: "Wallet",
			type: "CASH",
			currency: "ARS",
			balance: new Prisma.Decimal("10"),
		},
	});
	c.made.template = template.id;
	c.made.weekly = weekly.id;
	c.made.income = income.id;
	c.made.visa = visa.id;
	c.made.cash = cash.id;
}

const BILL: Target = {
	kind: "BILL",
	amount: "12000.00",
	dueDate: "2026-12-20",
	repeat: "MONTHLY",
};

const vectors: Vector[] = [
	{
		name: "ARS blue: Rent through every target kind (bill, template, debt, savings, none, Monthly again)",
		world: { spend: false },
		prepare: async (c) => {
			await makeReferences(c);
			// A stored rule that only counts on Monthly: leaving Monthly keeps it, entering Monthly resets it.
			await adminDb.envelope.update({
				where: { id: id(c, "Rent") },
				data: { leftoverRule: "SWEEP", leftoverSweepToId: id(c, "Dining") },
			});
		},
		steps: [
			{
				op: setTarget("Rent", "BILL", () => BILL),
				expect: {
					answer: {
						target: snap({
							kind: "BILL",
							targetAmount: "12000",
							targetDueDate: "2026-12-20",
							targetRepeat: "MONTHLY",
							targetStartMonth: 202611,
						}),
						previous: RENT_AT_SETUP,
						typed: ars(1_200_000),
						inBook: ars(1_200_000),
						incomplete: false,
					},
					bump: 1,
					bills: { billsShort: 600_000, state: "BILLS_SHORT" },
					stored: {
						envelope: "Rent",
						row: { kind: "BILL", leftoverRule: "SWEEP" },
					},
				},
			},
			{
				op: setTarget("Rent", "BILL", (c) => ({
					kind: "BILL_TEMPLATE",
					templateId: c.made.template as string,
				})),
				expect: {
					answer: { typed: null, inBook: ars(300_000), incomplete: false },
					bump: 1,
					bills: { billsShort: 150_000, state: "BILLS_SHORT" },
				},
			},
			{
				op: setTarget("Rent", "BILL", (c) => ({
					kind: "BILL_LIABILITY",
					liabilityId: c.made.visa as string,
				})),
				expect: {
					answer: { typed: null, inBook: ars(500_000), incomplete: false },
					bump: 1,
					bills: { billsShort: 500_000, state: "BILLS_SHORT" },
				},
			},
			{
				op: setTarget("Rent", "SAVINGS", () => ({
					kind: "SAVINGS",
					amount: "50000.00",
					dueDate: "2027-04-20",
				})),
				expect: {
					answer: {
						target: snap({
							kind: "SAVINGS",
							targetAmount: "50000",
							targetDueDate: "2027-04-20",
							targetStartMonth: 202611,
						}),
						typed: ars(5_000_000),
						inBook: ars(5_000_000),
					},
					bump: 1,
					bills: { billsShort: 833_334, state: "BILLS_SHORT" },
				},
			},
			{
				op: setTarget("Rent", "NONE", () => null),
				expect: {
					answer: {
						target: snap(),
						typed: null,
						inBook: null,
						incomplete: false,
					},
					bump: 1,
					bills: { billsShort: 0, state: "USED_UP" },
					stored: {
						envelope: "Rent",
						row: { kind: "NONE", leftoverRule: "SWEEP" },
					},
				},
			},
			// Entering Monthly takes the style's leftover default (Save first: carry) and drops the sweep, in the one write.
			{
				op: setTarget("Rent", "MONTHLY", () => monthly("800.00")),
				expect: {
					answer: {
						target: snap({
							kind: "MONTHLY",
							targetAmount: "800",
							targetStartMonth: 202611,
						}),
						previous: snap(),
						typed: ars(80_000),
						inBook: ars(80_000),
					},
					bump: 1,
					bills: { billsShort: 80_000, state: "BILLS_SHORT" },
					stored: {
						envelope: "Rent",
						row: {
							kind: "MONTHLY",
							leftoverRule: "CARRY",
							leftoverSweepToId: null,
						},
					},
				},
			},
			// Monthly to Monthly keeps the rule; the same target again changes only the start month, never the version when the month is the same.
			{
				op: setTarget("Rent", "MONTHLY", () =>
					monthly("900.00", { mode: "SET_ASIDE", cadence: "WEEK" }),
				),
				expect: {
					answer: {
						target: snap({
							kind: "MONTHLY",
							targetAmount: "900",
							targetMode: "SET_ASIDE",
							targetCadence: "WEEK",
							targetStartMonth: 202611,
						}),
					},
					bump: 1,
				},
			},
			{
				op: setTarget("Rent", "MONTHLY", () =>
					monthly("900.00", { mode: "SET_ASIDE", cadence: "WEEK" }),
				),
				expect: { bump: 0 },
			},
		],
	},
	{
		name: "ARS blue: a foreign target keeps its currency, valued at blue today; a missing rate is flagged, never 1",
		world: { spend: false },
		steps: [
			// USD 100 at blue 1,545 = 154,500.00 = 15_450_000.
			{
				op: setTarget("Dining", "MONTHLY", () =>
					monthly("100.00", { currency: "USD" }),
				),
				expect: {
					answer: {
						target: { targetAmount: "100", targetCurrency: "USD" },
						typed: ars(10_000, "USD"),
						inBook: ars(15_450_000),
						incomplete: false,
					},
					bump: 1,
				},
			},
			// EUR has no rate: the need reads 0 and the answer says so.
			{
				op: setTarget("Dining", "MONTHLY", () =>
					monthly("100.00", { currency: "EUR" }),
				),
				expect: {
					answer: {
						target: { targetAmount: "100", targetCurrency: "EUR" },
						typed: ars(10_000, "EUR"),
						inBook: null,
						incomplete: true,
					},
					bump: 1,
				},
			},
			// Back in the book currency: the target currency column clears.
			{
				op: setTarget("Dining", "MONTHLY", () => monthly("250.00")),
				expect: {
					answer: {
						target: { targetAmount: "250", targetCurrency: null },
						inBook: ars(25_000),
					},
					bump: 1,
				},
			},
		],
	},
	{
		name: "refusals in the server's order, each with its words and reason, nothing written",
		world: { spend: false },
		prepare: async (c) => {
			await makeReferences(c);
		},
		steps: [
			// The contract's own rule: no target goes with kind NONE only.
			{
				op: setTarget("Rent", "NONE", () => monthly("1.00")),
				expect: { body: {} },
			},
			{
				op: async (c) =>
					({
						kind: "setTarget",
						body: {
							id: "not-a-uuid",
							envelopeId: id(c, "Rent"),
							kind: "NONE",
							target: null,
						},
					}) as EnvelopeOp,
				expect: { body: {} },
			},
			// A digit beyond the currency's decimals names the key it converts.
			{
				op: setTarget("Rent", "SAVINGS", () => ({
					kind: "SAVINGS",
					amount: "10.00",
					monthly: "0.001",
				})),
				expect: {
					body: {
						message: "monthly 0.001 has more decimals than ARS allows (2)",
					},
				},
			},
			{
				op: setTarget("Rent", "BILL", () => ({
					kind: "BILL",
					amount: "10.00",
					currency: "JPY",
					dueDate: "2026-12-20",
					repeat: null,
				})),
				expect: { body: {} },
			},
			{
				op: setTarget("Rent", "BILL", () => ({
					kind: "BILL",
					amount: "10.5",
					currency: "JPY",
					dueDate: "2026-12-20",
					repeat: null,
				})),
				expect: {
					body: {
						message: "amount 10.5 has more decimals than JPY allows (0)",
					},
				},
			},
			// A missing envelope.
			{
				op: () => ({
					kind: "setTarget",
					body: {
						id: uuid(),
						envelopeId: GHOST,
						kind: "NONE",
						target: null,
					},
				}),
				expect: { refuse: { code: "NOT_FOUND", message: "no such envelope" } },
			},
			// Everything else is a Monthly or No target envelope.
			{
				op: setTarget("Spending", "BILL", () => BILL),
				expect: {
					refuse: {
						code: "INVALID",
						message: "Everything else is a Monthly or No target envelope",
					},
				},
			},
			// The shape: a kind that does not match its target input, a bill with no target (the contract's rule), a savings goal of all three fields.
			{
				op: setTarget("Rent", "SAVINGS", () => monthly("1.00")),
				expect: {
					refuse: {
						code: "INVALID",
						message: "a MONTHLY target needs a MONTHLY envelope",
					},
				},
			},
			{
				op: async (c) =>
					({
						kind: "setTarget",
						body: {
							id: uuid(),
							envelopeId: id(c, "Rent"),
							kind: "BILL",
							target: null,
						},
					}) as EnvelopeOp,
				// The contract's rule answers first: every kind but NONE takes a target.
				expect: { body: {} },
			},
			{
				op: setTarget("Rent", "SAVINGS", () => ({
					kind: "SAVINGS",
					amount: "10.00",
					dueDate: "2027-04-20",
					monthly: "1.00",
				})),
				expect: {
					refuse: {
						code: "INVALID",
						message:
							"a savings goal sets any two of amount, date and monthly, or the amount alone",
					},
				},
			},
			// What a bill follows.
			{
				op: setTarget("Rent", "BILL", (c) => ({
					kind: "BILL_TEMPLATE",
					templateId: c.made.weekly as string,
				})),
				expect: {
					refuse: {
						code: "INVALID",
						message:
							"a bill follows a recurring expense that repeats monthly, quarterly or yearly",
					},
				},
			},
			{
				op: setTarget("Rent", "BILL", (c) => ({
					kind: "BILL_TEMPLATE",
					templateId: c.made.income as string,
				})),
				expect: {
					refuse: {
						code: "INVALID",
						message:
							"a bill follows a recurring expense that repeats monthly, quarterly or yearly",
					},
				},
			},
			{
				op: setTarget("Rent", "BILL", (c) => ({
					kind: "BILL_LIABILITY",
					liabilityId: c.made.cash as string,
				})),
				expect: {
					refuse: {
						code: "INVALID",
						message: "a bill follows one of your debts",
					},
				},
			},
			// A template or a debt the device does not hold is the server's to judge.
			{
				op: setTarget("Rent", "BILL", () => ({
					kind: "BILL_TEMPLATE",
					templateId: GHOST,
				})),
				expect: { online: "reference_unknown", serverRefuses: "INVALID" },
			},
			{
				op: setTarget("Rent", "BILL", () => ({
					kind: "BILL_LIABILITY",
					liabilityId: GHOST,
				})),
				expect: { online: "reference_unknown", serverRefuses: "INVALID" },
			},
		],
	},
	{
		name: "the version guard comes first: a used change id, a stale version, then the state checks (archived after the read)",
		world: { spend: false },
		steps: [
			{
				op: setTarget("Dining", "MONTHLY", () => monthly("300.00"), {
					id: "11111111-1111-4111-8111-111111111111",
				}),
				expect: { bump: 1 },
			},
			// The id is used: ID_REUSED answers before the version is compared.
			{
				op: setTarget("Dining", "MONTHLY", () => monthly("301.00"), {
					id: "11111111-1111-4111-8111-111111111111",
					expectedVersion: async (c) => (await c.version("Dining")) - 1,
				}),
				expect: {
					refuse: {
						code: "ID_REUSED",
						message: "that id was already used for another change",
					},
				},
			},
			// Without a version, the id is checked after the state checks.
			{
				op: setTarget("Dining", "MONTHLY", () => monthly("302.00"), {
					id: "11111111-1111-4111-8111-111111111111",
				}),
				expect: { refuse: { code: "ID_REUSED" } },
			},
			// A stale version is a 409 that makes the caller read again.
			{
				op: setTarget("Dining", "MONTHLY", () => monthly("303.00"), {
					expectedVersion: async (c) => (await c.version("Dining")) - 1,
				}),
				expect: {
					refuse: {
						code: "ENVELOPE_CHANGED",
						message: "this envelope changed since you read it",
					},
				},
			},
			// The version the caller read is the one it has: the edit goes in.
			{
				op: setTarget("Dining", "MONTHLY", () => monthly("304.00"), {
					expectedVersion: (c) => c.version("Dining"),
				}),
				expect: { bump: 1 },
			},
			// Archived after the read: the stale version answers first (409), not "archived" (400).
			{
				before: async (c) => {
					await adminDb.envelope.update({
						where: { id: id(c, "Dining") },
						data: { archivedAt: new Date() },
					});
				},
				op: setTarget("Dining", "MONTHLY", () => monthly("305.00"), {
					expectedVersion: async (c) => (await c.version("Dining")) - 1,
				}),
				expect: { refuse: { code: "ENVELOPE_CHANGED" } },
			},
			// With the version it has now, the state check answers.
			{
				op: setTarget("Dining", "MONTHLY", () => monthly("306.00"), {
					expectedVersion: (c) => c.version("Dining"),
				}),
				expect: {
					refuse: { code: "INVALID", message: "that envelope is archived" },
				},
			},
		],
	},
	{
		name: "an envelope linked to a Wealth account stays a savings goal",
		world: { spend: false },
		prepare: async (c) => {
			const account = await fixtureDb.assetAccount.create({
				data: {
					userId: c.w.userId,
					name: "Savings",
					type: "INVESTMENT",
					currency: "ARS",
					balance: new Prisma.Decimal("10"),
				},
			});
			await adminDb.envelope.update({
				where: { id: id(c, "Dining") },
				data: { kind: "SAVINGS", wealthAccountId: account.id },
			});
		},
		steps: [
			{
				op: setTarget("Dining", "MONTHLY", () => monthly("1.00")),
				expect: {
					refuse: {
						code: "INVALID",
						message:
							"an envelope linked to a Wealth account stays a savings goal",
					},
				},
			},
			{
				op: setTarget("Dining", "SAVINGS", () => ({
					kind: "SAVINGS",
					amount: "100.00",
					dueDate: "2027-04-20",
				})),
				expect: { bump: 1 },
			},
		],
	},
	{
		name: "Flex book (the setup funds Rent and Dining): a target moves no money, and no Left",
		world: { spend: false, style: "FLEX" },
		steps: [
			{
				op: setTarget("Rent", "MONTHLY", () => monthly("600.00")),
				expect: {
					answer: { typed: ars(60_000), inBook: ars(60_000) },
					bump: 1,
					stored: {
						envelope: "Rent",
						row: { leftoverRule: "CARRY", kind: "MONTHLY" },
					},
				},
			},
			{
				op: setTarget("Dining", "SAVINGS", () => ({
					kind: "SAVINGS",
					amount: "500.00",
					monthly: "50.00",
				})),
				expect: {
					answer: {
						target: {
							targetAmount: "500",
							targetMonthlyAmount: "50",
							targetDueDate: null,
						},
					},
					bump: 1,
				},
			},
		],
	},
	{
		name: "Every peso book: a target on a pool envelope",
		world: { spend: false, style: "EVERY_DOLLAR" },
		steps: [
			{
				op: setTarget("Spending", "MONTHLY", () => monthly("700.00")),
				expect: { answer: { inBook: ars(70_000) }, bump: 1 },
			},
			{
				op: setTarget("Spending", "NONE", () => null),
				expect: { answer: { target: snap(), inBook: null }, bump: 1 },
			},
		],
	},
	{
		name: "start day 15: the target counts from the book's current month, which turns on the 15th",
		// Nov 14 12:00 in Buenos Aires: the budget month that began Oct 15 (202610) is current.
		world: { spend: false, startDay: 15 },
		steps: [
			{
				op: setTarget("Rent", "MONTHLY", () => monthly("600.00")),
				expect: {
					answer: { target: { targetStartMonth: 202610 } },
					bump: 1,
				},
			},
			// Nov 15 03:00Z is Nov 15 00:00 there: 202611 is current.
			{
				now: "2026-11-15T03:00:00Z",
				op: setTarget("Rent", "MONTHLY", () => monthly("700.00")),
				expect: {
					answer: { target: { targetStartMonth: 202611 } },
					bump: 1,
				},
			},
		],
	},
	{
		name: "JPY book (no decimals)",
		world: { currency: "JPY", startingMinor: 1_000_000, spend: false },
		steps: [
			{
				op: setTarget("Rent", "MONTHLY", () => monthly("1500")),
				expect: {
					answer: {
						target: { targetAmount: "1500", targetCurrency: null },
						typed: ars(1_500, "JPY"),
						inBook: ars(1_500, "JPY"),
					},
					bump: 1,
				},
			},
			{
				op: setTarget("Rent", "MONTHLY", () => monthly("1500.5")),
				expect: {
					body: {
						message: "amount 1500.5 has more decimals than JPY allows (0)",
					},
				},
			},
			{
				op: setTarget("Rent", "SAVINGS", () => ({
					kind: "SAVINGS",
					amount: "12000",
					monthly: "250",
				})),
				expect: {
					answer: {
						target: { targetAmount: "12000", targetMonthlyAmount: "250" },
						typed: ars(12_000, "JPY"),
					},
					bump: 1,
				},
			},
		],
	},
	{
		name: "KWD book (three decimals)",
		world: { currency: "KWD", startingMinor: 1_000_000, spend: false },
		steps: [
			// KWD 1.500: 1_500 fils, stored as "1.5".
			{
				op: setTarget("Rent", "MONTHLY", () => monthly("1.500")),
				expect: {
					answer: {
						target: { targetAmount: "1.5" },
						typed: ars(1_500, "KWD"),
						inBook: ars(1_500, "KWD"),
					},
					bump: 1,
				},
			},
			{
				op: setTarget("Rent", "SAVINGS", () => ({
					kind: "SAVINGS",
					amount: "10.000",
					monthly: "0.250",
				})),
				expect: {
					answer: {
						target: { targetAmount: "10", targetMonthlyAmount: "0.25" },
						typed: ars(10_000, "KWD"),
					},
					bump: 1,
				},
			},
			{
				op: setTarget("Rent", "MONTHLY", () => monthly("1.5001")),
				expect: {
					body: {
						message: "amount 1.5001 has more decimals than KWD allows (3)",
					},
				},
			},
		],
	},
	{
		name: "rename and regroup: one bump for each write, a name present is a rename, the group's order is last in the book",
		world: { spend: false },
		steps: [
			// By hand: setup numbers Rent 0, Dining 1, Spending 2.
			{
				op: update("Rent", { name: "Rent and bills" }),
				expect: {
					answer: {
						renamed: { from: "Rent", to: "Rent and bills" },
						group: null,
						routed: [],
						movements: [],
						envelopes: [],
					},
					bump: 1,
					stored: { envelope: "Rent", row: { name: "Rent and bills" } },
				},
			},
			// A name equal to the stored one is a rename too: the version moves.
			{
				op: update("Rent", { name: "Rent and bills" }),
				expect: {
					answer: { renamed: { from: "Rent and bills", to: "Rent and bills" } },
					bump: 1,
				},
			},
			// Regroup: Rent goes to Spending and takes the next order, 3.
			{
				op: update("Rent", { groupId: (c) => c.groups.Spending as string }),
				expect: {
					bump: 1,
					stored: { envelope: "Rent", row: { sortOrder: 3 } },
				},
			},
			// Rename and regroup in one write bump once (the trigger sees the SQL increment).
			{
				op: update("Dining", {
					name: "Eating out",
					groupId: (c) => c.groups.Bills as string,
				}),
				expect: {
					answer: {
						renamed: { from: "Dining", to: "Eating out" },
					},
					bump: 1,
					stored: { envelope: "Dining", row: { sortOrder: 4 } },
				},
			},
			// Out of its group.
			{
				op: update("Dining", { groupId: () => null }),
				expect: {
					answer: { group: { to: null } },
					bump: 1,
					stored: { envelope: "Dining", row: { groupId: null } },
				},
			},
			// The group it is in: nothing to write.
			{
				op: update("Dining", { groupId: () => null }),
				expect: { bump: 0 },
			},
			// A group that is not there.
			{
				op: update("Spending", { groupId: () => GHOST }),
				expect: { refuse: { code: "NOT_FOUND", message: "no such group" } },
			},
			// A stale version, and a used id before it.
			{
				op: update("Rent", {
					name: "Rent again",
					expectedVersion: async (c) => (await c.version("Rent")) - 1,
				}),
				expect: {
					refuse: {
						code: "ENVELOPE_CHANGED",
						message: "this envelope changed since you read it",
					},
				},
			},
			{
				op: update("Rent", {
					name: "Rent again",
					expectedVersion: (c) => c.version("Rent"),
				}),
				expect: { bump: 1 },
			},
			// Categories move on the server only.
			{
				op: update("Rent", { categoryIds: [] }),
				expect: { online: "categories" },
			},
			// The contract's rule: something to change.
			{
				op: update("Rent", {}),
				expect: { body: {} },
			},
		],
	},
	{
		name: "rename and regroup in a Flex book and an archived envelope",
		world: { spend: false, style: "FLEX" },
		steps: [
			{
				op: update("Dining", {
					name: "Food",
					groupId: (c) => c.groups.Bills as string,
				}),
				expect: { bump: 1 },
			},
			{
				before: async (c) => {
					await adminDb.envelope.update({
						where: { id: id(c, "Rent") },
						data: { archivedAt: new Date() },
					});
				},
				op: update("Rent", { name: "Gone" }),
				expect: {
					refuse: { code: "INVALID", message: "that envelope is archived" },
				},
			},
		],
	},
];

let ips = 0;

async function post(w: World, op: EnvelopeOp) {
	const headers = await mobileFrom(`198.51.100.${150 + (ips++ % 90)}`)(
		w.userId,
	);
	const res = await call(
		op.kind === "setTarget"
			? `/budget/envelopes/${op.body.envelopeId}/target`
			: `/budget/envelopes/${op.body.envelopeId}`,
		{
			method: op.kind === "setTarget" ? "POST" : "PATCH",
			headers,
			body: op.body,
			idempotent: true,
		},
	);
	const json = JSON.parse(await res.text()) as Record<string, unknown>;
	return { ok: res.ok, status: res.status, json };
}

const FIGURES = [...ENVELOPE_EDIT_FIGURES];

/** What the month says about bills and the verdict, and every envelope's target, from a month view. */
const monthOf = (m: NonNullable<Awaited<ReturnType<typeof getMonth>>>) => ({
	toAssign: m.toAssign,
	leftToSpend: m.leftToSpend,
	verdict: m.verdict,
	envelopes: m.groups
		.flatMap((g) => g.envelopes)
		.map((e) => ({
			id: e.id,
			left: e.left,
			status: e.status,
			target: e.target,
		}))
		.sort((a, b) => a.id.localeCompare(b.id)),
});

async function runStep(c: Ctx, step: Step) {
	const now = new Date(step.now ?? NOW.toISOString());
	vi.setSystemTime(now);
	await step.before?.(c);
	const op = await step.op(c);
	const device = await engineStoreOf(c.w.userId, { budget: true });
	const before = Object.fromEntries(
		device
			.snapshot()
			.list("envelopes")
			.map((r) => [r.id, r]),
	);
	const versionBefore = new Map(
		(await adminDb.envelope.findMany({ where: { bookId: c.w.bookId } })).map(
			(e) => [e.id, e.version],
		),
	);
	const usedIds = new Set(
		(
			await adminDb.envelopeChange.findMany({ where: { bookId: c.w.bookId } })
		).map((r) => r.id),
	);
	const plan = envelopePlanOf(op, { userId: c.w.userId, now, usedIds });
	const db = new LocalDb(device);
	const deviceOutcome = await db.write(plan.id, plan.write).then(
		(value) => ({ ok: true as const, value }),
		(error: unknown) => ({ ok: false as const, error }),
	);
	const sent = await post(c.w, op);
	const after = await engineStoreOf(c.w.userId, { budget: true });
	const want = step.expect;
	const unchanged = () =>
		sameValue(
			Object.fromEntries(
				device
					.snapshot()
					.list("envelopes")
					.map((r) => [r.id, r]),
			),
			before,
		);

	if ("online" in want) {
		expect(deviceOutcome.ok).toBe(false);
		const error = (deviceOutcome as { error: { reason?: string } }).error;
		expect(error.reason).toBe(want.online);
		expect(unchanged()).toBe(true);
		if (want.serverRefuses) {
			expect(sent.ok, JSON.stringify(sent.json)).toBe(false);
			expect(sent.json.reason).toBe(BUDGET_REASON_OF[want.serverRefuses]);
		}
		return;
	}

	if ("body" in want) {
		expect(sent.ok, JSON.stringify(sent.json)).toBe(false);
		expect(deviceOutcome.ok).toBe(false);
		const error = (deviceOutcome as { error: Error }).error;
		expect(error).toBeInstanceOf(MovementBodyError);
		if (want.body.message !== undefined) {
			expect(error.message).toBe(want.body.message);
			expect(sent.json.detail).toBe(want.body.message);
		}
		expect(unchanged()).toBe(true);
		expect(differingEnvelopeRows(device, after)).toEqual([]);
		return;
	}

	if ("refuse" in want) {
		expect(sent.ok, JSON.stringify(sent.json)).toBe(false);
		expect(deviceOutcome.ok).toBe(false);
		const error = (deviceOutcome as { error: EnvelopeError }).error;
		expect(error).toBeInstanceOf(EnvelopeError);
		expect(error.code).toBe(want.refuse.code);
		if (want.refuse.message !== undefined)
			expect(error.message).toBe(want.refuse.message);
		// The server's words and its stable reason.
		expect(error.message).toBe(sent.json.detail);
		expect(BUDGET_REASON_OF[error.code]).toBe(sent.json.reason);
		// A refusal writes nothing on either side.
		expect(unchanged()).toBe(true);
		expect(differingEnvelopeRows(device, after)).toEqual([]);
		return;
	}

	expect(sent.ok, JSON.stringify(sent.json)).toBe(true);
	if (!deviceOutcome.ok) throw deviceOutcome.error;
	const got = deviceOutcome.value.value;
	// The rows, column by column, the version included.
	expect(differingEnvelopeRows(device, after)).toEqual([]);
	// The answer, equal to the server's.
	expect(JSON.parse(JSON.stringify(got))).toEqual(sent.json.result);
	if (want.answer) expect(got).toMatchObject(want.answer);
	// One bump for a write, none for nothing to write, as hand-derived.
	const envelopeId = op.body.envelopeId;
	const stored = device.get("envelopes", envelopeId);
	expect(stored?.version).toBe(
		(versionBefore.get(envelopeId) as number) + (want.bump ?? 1),
	);
	if (want.stored) {
		const row = device.get("envelopes", id(c, want.stored.envelope));
		expect(row).toMatchObject(want.stored.row);
	}
	// The figures an edit can move, for every envelope the answer or the world names.
	for (const envelope of [c.w.ids.Rent, c.w.ids.Dining] as string[]) {
		const narrowing = { envelopeId: envelope };
		expectSame(
			await deviceReadFrom(device, c.w.userId, FIGURES, narrowing, () => now),
			await serverRead(c.w.userId, FIGURES, narrowing),
			FIGURES,
		);
	}
	// The month: the bills need and the verdict, with every envelope's target, equal on both sides.
	const server = await getMonth(c.w.userId);
	const onDevice = await deviceMonthView(device, c.w.userId, () => now);
	if (!server || !onDevice) throw new Error("no month view");
	expect(monthOf(onDevice)).toEqual(monthOf(server));
	if (want.bills) {
		expect(onDevice.leftToSpend.billsShort.minor).toBe(want.bills.billsShort);
		expect(onDevice.verdict.state).toBe(want.bills.state);
	}
}

async function contextOf(w: World, currency: string): Promise<Ctx> {
	const groups = Object.fromEntries(
		(await adminDb.envelopeGroup.findMany({ where: { bookId: w.bookId } })).map(
			(g) => [g.name, g.id],
		),
	);
	return {
		w,
		currency,
		groups,
		made: {},
		version: async (name) =>
			(await adminDb.envelope.findUniqueOrThrow({ where: { id: w.ids[name] } }))
				.version,
	};
}

describe("envelope edit conformance (server and device, real Postgres)", () => {
	for (const vector of vectors)
		it(vector.name, async () => {
			const w = await arsWorld(vector.world);
			const c = await contextOf(w, vector.world?.currency ?? "ARS");
			await vector.prepare?.(c);
			for (const step of vector.steps) await runStep(c, step);
		}, 180_000);
});

describe("the device mutations touch what the server's do", () => {
	it.each([
		["setTarget", ENVELOPE_SET_TARGET_MUTATION, setTargetMutation],
		["updateEnvelope", ENVELOPE_UPDATE_MUTATION, updateEnvelopeMutation],
	] as const)("%s: id and figures", (_name, device, server) => {
		expect(device.id).toBe(server.id);
		expect([...device.touches].sort()).toEqual([...server.touches].sort());
	});

	it("narrow to the same envelope as the server's mutations", () => {
		const base = { id: uuid(), envelopeId: "env-a", userId: "u", now: NOW };
		expect(
			ENVELOPE_SET_TARGET_MUTATION.scope?.({
				...base,
				kind: "NONE",
				target: null,
			}),
		).toEqual(
			setTargetMutation.scope?.({
				id: base.id,
				envelopeId: "env-a",
				kind: "NONE",
				target: null,
			}),
		);
		expect(ENVELOPE_UPDATE_MUTATION.scope?.({ ...base, name: "x" })).toEqual(
			updateEnvelopeMutation.scope?.({
				id: base.id,
				envelopeId: "env-a",
				name: "x",
			}),
		);
	});
});
