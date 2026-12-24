/**
 * What Postgres refuses beyond the Prisma schema: CHECK constraints and
 * partial unique indexes of the held tables. `definition` is the live one as
 * Postgres prints it; catalog.pg.test.ts fails when a migration adds one,
 * drops one or changes its text, so the port next to it is read again.
 */
import { known, type Model, type Row } from "./model";
import { JSON_NULL } from "./values";

interface Check {
	readonly model: string;
	readonly name: string;
	readonly definition: string;
	/** null is unknown, which a CHECK lets pass. */
	readonly holds: (row: Row) => boolean | null;
}

const num = (v: unknown) => (v === null ? null : Number(v));
const atLeast = (column: string, least: number) => (row: Row) => {
	const n = num(row[column]);
	return n === null ? null : n >= least;
};
const above = (column: string, floor: number) => (row: Row) => {
	const n = num(row[column]);
	return n === null ? null : n > floor;
};
const between = (column: string, low: number, high: number) => (row: Row) => {
	const n = num(row[column]);
	return n === null ? null : n >= low && n <= high;
};
/** A YYYYMM number whose month is 1 to 12. */
const isMonth = (column: string) => (row: Row) => {
	const month = Number(row[column]) % 100;
	return month >= 1 && month <= 12;
};
const has = (row: Row, column: string) => row[column] !== null;
const matches = (column: string, pattern: RegExp) => (row: Row) =>
	row[column] === null ? null : pattern.test(row[column] as string);
const isParty = (column: string) => (row: Row) =>
	["user", "guest", "shadow"].includes(row[column] as string);

const PARTY = (column: string) =>
	`CHECK (("${column}" = ANY (ARRAY['user'::"ParticipantType", 'guest'::"ParticipantType", 'shadow'::"ParticipantType"])))`;

function legFitsSource(row: Row): boolean {
	const [transfer, expense, account] = [
		has(row, "transferId"),
		has(row, "expenseId"),
		has(row, "accountId"),
	];
	switch (row.source) {
		case "TRANSFER":
			return transfer && !expense;
		case "FEE":
			return transfer && expense;
		case "INCOME":
			return expense && !transfer && account;
		default:
			return account && !transfer && !expense;
	}
}

export const CHECKS: readonly Check[] = [
	{
		model: "AccountLeg",
		name: "account_leg_counted_check",
		definition: `CHECK (("countedUnits" >= (0)::numeric))`,
		holds: atLeast("countedUnits", 0),
	},
	{
		model: "AccountLeg",
		name: "account_leg_home_check",
		definition: `CHECK ((("homeAmount" IS NULL) = ("homeCurrency" IS NULL)))`,
		holds: (r) => has(r, "homeAmount") === has(r, "homeCurrency"),
	},
	{
		model: "AccountLeg",
		name: "account_leg_source_check",
		definition: `CHECK ((((source = 'TRANSFER'::"AccountLegSource") AND ("transferId" IS NOT NULL) AND ("expenseId" IS NULL)) OR ((source = 'FEE'::"AccountLegSource") AND ("transferId" IS NOT NULL) AND ("expenseId" IS NOT NULL)) OR ((source = 'INCOME'::"AccountLegSource") AND ("expenseId" IS NOT NULL) AND ("transferId" IS NULL) AND ("accountId" IS NOT NULL)) OR ((source = 'BALANCE_UPDATE'::"AccountLegSource") AND ("accountId" IS NOT NULL) AND ("transferId" IS NULL) AND ("expenseId" IS NULL))))`,
		holds: legFitsSource,
	},
	{
		model: "AssetAccount",
		name: "asset_account_counted_units_check",
		definition: `CHECK (("countedUnits" >= (0)::numeric))`,
		holds: atLeast("countedUnits", 0),
	},
	{
		model: "BookPeriod",
		name: "book_period_from_month_check",
		definition: `CHECK (((("fromMonth" % 100) >= 1) AND (("fromMonth" % 100) <= 12)))`,
		holds: isMonth("fromMonth"),
	},
	{
		model: "BookPeriod",
		name: "book_period_start_day_check",
		definition: `CHECK ((("startDay" >= 1) AND ("startDay" <= 28)))`,
		holds: between("startDay", 1, 28),
	},
	{
		model: "Budget",
		name: "budget_amount_non_negative",
		definition: "CHECK ((amount >= (0)::numeric))",
		holds: atLeast("amount", 0),
	},
	{
		model: "BudgetBook",
		name: "budget_book_month_start_day_check",
		definition: `CHECK ((("monthStartDay" >= 1) AND ("monthStartDay" <= 28)))`,
		holds: between("monthStartDay", 1, 28),
	},
	{
		model: "BudgetBook",
		name: "budget_book_start_month_check",
		definition: `CHECK (((("startMonth" % 100) >= 1) AND (("startMonth" % 100) <= 12)))`,
		holds: isMonth("startMonth"),
	},
	{
		model: "BudgetBook",
		name: "budget_book_week_start_day_check",
		definition: `CHECK ((("weekStartDay" >= 0) AND ("weekStartDay" <= 6)))`,
		holds: between("weekStartDay", 0, 6),
	},
	{
		model: "BudgetMovement",
		name: "budget_movement_amount_check",
		definition: "CHECK ((amount > (0)::numeric))",
		holds: above("amount", 0),
	},
	{
		model: "BudgetMovement",
		name: "budget_movement_distinct_check",
		definition: `CHECK (("fromEnvelopeId" IS DISTINCT FROM "toEnvelopeId"))`,
		holds: (r) => r.fromEnvelopeId !== r.toEnvelopeId,
	},
	{
		model: "BudgetMovement",
		name: "budget_movement_month_check",
		definition: "CHECK ((((month % 100) >= 1) AND ((month % 100) <= 12)))",
		holds: isMonth("month"),
	},
	{
		model: "BudgetMovement",
		name: "budget_movement_side_check",
		definition: `CHECK ((("fromEnvelopeId" IS NOT NULL) OR ("toEnvelopeId" IS NOT NULL)))`,
		holds: (r) => has(r, "fromEnvelopeId") || has(r, "toEnvelopeId"),
	},
	{
		model: "Envelope",
		name: "envelope_sweep_check",
		definition: `CHECK (((("leftoverRule" = 'SWEEP'::"LeftoverRule") = ("leftoverSweepToId" IS NOT NULL)) AND ("leftoverSweepToId" IS DISTINCT FROM id)))`,
		holds: (r) =>
			(r.leftoverRule === "SWEEP") === has(r, "leftoverSweepToId") &&
			r.leftoverSweepToId !== r.id,
	},
	{
		model: "Envelope",
		name: "envelope_target_amount_check",
		definition: `CHECK ((("targetAmount" IS NULL) OR ("targetAmount" >= (0)::numeric)))`,
		holds: atLeast("targetAmount", 0),
	},
	{
		model: "Envelope",
		name: "envelope_target_monthly_check",
		definition: `CHECK ((("targetMonthlyAmount" IS NULL) OR ("targetMonthlyAmount" >= (0)::numeric)))`,
		holds: atLeast("targetMonthlyAmount", 0),
	},
	{
		model: "ExchangeRate",
		name: "exchange_rate_rate_positive",
		definition: "CHECK ((rate > (0)::numeric))",
		holds: above("rate", 0),
	},
	{
		model: "Expense",
		name: "expense_amount_positive",
		definition: "CHECK ((amount > (0)::numeric))",
		holds: above("amount", 0),
	},
	{
		model: "Expense",
		name: "expense_exchange_rate_positive",
		definition: `CHECK (("exchangeRate" > (0)::numeric))`,
		holds: above("exchangeRate", 0),
	},
	{
		model: "Expense",
		name: "expense_home_leg_check",
		definition: `CHECK (((("homeCurrency" IS NULL) = ("homeRate" IS NULL)) AND (("homeRate" IS NULL) = ("homeAmount" IS NULL)) AND (("homeRate" IS NULL) OR ("homeRate" > (0)::numeric))))`,
		holds: (r) =>
			has(r, "homeCurrency") === has(r, "homeRate") &&
			has(r, "homeRate") === has(r, "homeAmount") &&
			(!has(r, "homeRate") || Number(r.homeRate) > 0),
	},
	{
		model: "Expense",
		name: "expense_in_type_check",
		definition: `CHECK ((((direction = 'IN'::"ExpenseDirection") AND ("entryKind" = 'STANDARD'::"EntryKind")) = ("inType" IS NOT NULL)))`,
		holds: (r) =>
			(r.direction === "IN" && r.entryKind === "STANDARD") === has(r, "inType"),
	},
	{
		model: "Expense",
		name: "expense_rate_type_check",
		definition: `CHECK ((("rateType" IS NULL) OR (("rateType")::text ~ '^[a-z0-9_-]{1,32}$'::text)))`,
		holds: matches("rateType", /^[a-z0-9_-]{1,32}$/),
	},
	{
		model: "MonthClose",
		name: "month_close_month_check",
		definition: "CHECK ((((month % 100) >= 1) AND ((month % 100) <= 12)))",
		holds: isMonth("month"),
	},
	{
		model: "MonthClose",
		name: "month_close_revision_check",
		definition: "CHECK ((revision >= 1))",
		holds: atLeast("revision", 1),
	},
	{
		model: "ProjectParticipant",
		name: "project_participant_budget_envelope_check",
		definition: `CHECK ((("budgetEnvelopeId" IS NULL) OR ("budgetRouting" = 'ENVELOPE'::"ProjectBudgetRouting")))`,
		holds: (r) => !has(r, "budgetEnvelopeId") || r.budgetRouting === "ENVELOPE",
	},
	{
		model: "ProjectParticipant",
		name: "project_participant_membership_dates_check",
		definition: `CHECK ((("leftOn" IS NULL) OR ("joinedOn" IS NULL) OR ("leftOn" > "joinedOn")))`,
		holds: (r) =>
			!has(r, "leftOn") ||
			!has(r, "joinedOn") ||
			(r.leftOn as Date) > (r.joinedOn as Date),
	},
	{
		model: "Settlement",
		name: "settlement_fromParticipantType_check",
		definition: PARTY("fromParticipantType"),
		holds: isParty("fromParticipantType"),
	},
	{
		model: "Settlement",
		name: "settlement_toParticipantType_check",
		definition: PARTY("toParticipantType"),
		holds: isParty("toParticipantType"),
	},
	{
		model: "SharedTransaction",
		name: "shared_transaction_createdByType_check",
		definition: PARTY("createdByType"),
		holds: isParty("createdByType"),
	},
	{
		model: "SharedTransaction",
		name: "shared_transaction_paidByType_check",
		definition: PARTY("paidByType"),
		holds: isParty("paidByType"),
	},
	{
		model: "SplitParticipant",
		name: "split_participant_participantType_check",
		definition: PARTY("participantType"),
		holds: isParty("participantType"),
	},
	{
		model: "Transfer",
		name: "transfer_amounts_check",
		definition: `CHECK ((("fromAmount" > (0)::numeric) AND ("toAmount" > (0)::numeric)))`,
		holds: (r) => Number(r.fromAmount) > 0 && Number(r.toAmount) > 0,
	},
	{
		model: "Transfer",
		name: "transfer_counted_check",
		definition: `CHECK ((("countedFromUnits" >= (0)::numeric) AND ("countedToUnits" >= (0)::numeric)))`,
		holds: (r) =>
			Number(r.countedFromUnits) >= 0 && Number(r.countedToUnits) >= 0,
	},
	{
		model: "Transfer",
		name: "transfer_exchange_check",
		definition: `CHECK (((kind = 'EXCHANGE'::"TransferKind") = ("fromCurrency" <> "toCurrency")))`,
		holds: (r) => (r.kind === "EXCHANGE") === (r.fromCurrency !== r.toCurrency),
	},
	{
		model: "User",
		name: "user_default_rate_types_check",
		definition: `CHECK ((jsonb_typeof("defaultRateTypes") = 'object'::text))`,
		holds: ({ defaultRateTypes: v }) =>
			typeof v === "object" && !!v && !Array.isArray(v) && v !== JSON_NULL,
	},
	{
		model: "User",
		name: "user_fiscalMonthStartDay_check",
		definition: `CHECK ((("fiscalMonthStartDay" >= 1) AND ("fiscalMonthStartDay" <= 28)))`,
		holds: between("fiscalMonthStartDay", 1, 28),
	},
	{
		model: "User",
		name: "user_time_zone_check",
		definition: `CHECK ((("timeZone" IS NULL) OR (("timeZone")::text ~ '^[A-Za-z0-9_+/-]{1,64}$'::text)))`,
		holds: matches("timeZone", /^[A-Za-z0-9_+/-]{1,64}$/),
	},
	{
		model: "User",
		name: "user_username_lowercase",
		definition: "CHECK (((username)::text = lower((username)::text)))",
		holds: (r) => r.username === (r.username as string).toLowerCase(),
	},
	{
		model: "WealthTransfer",
		name: "wealth_transfer_amount_check",
		definition: "CHECK ((amount > (0)::numeric))",
		holds: above("amount", 0),
	},
];

interface PartialUnique {
	readonly model: string;
	readonly name: string;
	readonly definition: string;
	readonly fields: readonly string[];
	readonly covers: (row: Row) => boolean;
}

export const PARTIAL_UNIQUES: readonly PartialUnique[] = [
	{
		model: "BudgetBook",
		name: "budget_book_personal_key",
		definition: `CREATE UNIQUE INDEX budget_book_personal_key ON public.budget_book USING btree ("createdById") WHERE "isPersonal"`,
		fields: ["createdById"],
		covers: (r) => r.isPersonal === true,
	},
	{
		model: "BudgetDraft",
		name: "budget_draft_one_open",
		definition: `CREATE UNIQUE INDEX budget_draft_one_open ON public.budget_draft USING btree ("bookId", month, kind) WHERE (status = 'OPEN'::"DraftStatus")`,
		fields: ["bookId", "month", "kind"],
		covers: (r) => r.status === "OPEN",
	},
	{
		model: "BudgetDraft",
		name: "budget_draft_one_saved_plan",
		definition: `CREATE UNIQUE INDEX budget_draft_one_saved_plan ON public.budget_draft USING btree ("bookId", month) WHERE ((status = 'APPLIED'::"DraftStatus") AND (kind = 'PLAN'::"DraftKind"))`,
		fields: ["bookId", "month"],
		covers: (r) => r.status === "APPLIED" && r.kind === "PLAN",
	},
];

function grouped<T extends { model: string }>(
	list: readonly T[],
): ReadonlyMap<string, T[]> {
	const out = new Map<string, T[]>();
	for (const x of list) out.set(x.model, [...(out.get(x.model) ?? []), x]);
	return out;
}
const checksOf = grouped(CHECKS);
const uniquesOf = grouped(PARTIAL_UNIQUES);

/** The keys that must be unique for `row`, partial ones it falls under included. */
export const uniqueKeysOf = (
	m: Model,
	row: Row,
): {
	name: string;
	fields: readonly string[];
	covers?: (r: Row) => boolean;
}[] => [
	...m.uniques,
	...(uniquesOf.get(m.name) ?? []).filter((u) => u.covers(row)),
];

/** Refuses a row a CHECK would. */
export function check(m: Model, row: Row): void {
	for (const c of checksOf.get(m.name) ?? [])
		if (c.holds(row) === false)
			throw known("P2004", `The constraint ${c.name} failed`, {
				modelName: m.name,
				constraint: c.name,
			});
}
