// Which set-aside choices can be kept while protection is off, and what is sent
// for one. There are no rows here to put it back into then, so it is made as an
// ordinary call: `expenses.create` or `expenses.update`. Neither says more of a
// row than its form does, so only a choice that is one plain outgoing expense is
// sent. Anything else would be kept as something it was not, and stays a file.
//
// This file owns that rule and is pure; device-account's keep-off.ts asks the
// server and sends.
import {
	SEALED_COLUMNS_MODELS,
	type SEALED_TABLES,
} from "@retrospend/api-contract/protection-inventory";
import { fromMinor, toMinor } from "@retrospend/domain/envelope/units";
import {
	type PutBody,
	putBodyOf,
} from "@retrospend/domain/expense-write/put-body";
import { dec } from "@retrospend/domain/precise-decimal";
import { CUSTOM_RATE_TYPE } from "@retrospend/domain/rate-booking";
import { dayKey, parseDateOnlyIn } from "@retrospend/domain/time-zone";
import type { Aside } from "./aside";
import { MADE_AGAIN } from "./namers";
import type { FullRow, SetAsideRow } from "./types";

type Row = FullRow["row"];
type Column = keyof (typeof SEALED_TABLES)["Expense"]["columns"];

/** Why a choice is no plain outgoing expense. */
export type NotPlain =
	| "no_copy"
	| "deletion"
	| "account"
	| "shared"
	| "other_record"
	| "several"
	| "unknown_column"
	| "money_in"
	| "not_spending"
	| "draft"
	| "spread"
	| "recurring"
	| "envelope"
	| "moved_in"
	| "plan"
	| "import"
	| "typed_rate"
	| "unnamed_rate"
	| "other_change";

/**
 * What the two calls make of each column. A column that is new here does not
 * compile before somebody said which it is.
 * - `said`: the form has a field of that name.
 * - `booked`: the server makes it, from what is said.
 * - `is`: what an expense made by that form has there, and why another value is
 *   none. `always`: also of a row that is only edited. The others an edit leaves
 *   as they are.
 */
type Place =
	| "said"
	| "booked"
	| { is: string | boolean | null; why: NotPlain; always?: true };
const COLUMNS: Readonly<Record<Column, Place>> = {
	id: "booked",
	userId: "booked",
	title: "said",
	amount: "said",
	currency: "said",
	date: "said",
	categoryId: "said",
	amountInUSD: "booked",
	exchangeRate: "booked",
	pricingSource: "booked",
	location: "said",
	description: "said",
	status: { is: "FINALIZED", why: "draft", always: true },
	createdAt: "booked",
	updatedAt: "booked",
	isAmortizedParent: { is: false, why: "spread", always: true },
	isAmortizedChild: { is: false, why: "spread", always: true },
	parentId: { is: null, why: "spread", always: true },
	recurringTemplateId: { is: null, why: "recurring" },
	excludeFromAnalytics: "said",
	direction: { is: "OUT", why: "money_in", always: true },
	entryKind: { is: "STANDARD", why: "not_spending", always: true },
	inType: { is: null, why: "money_in", always: true },
	amortizeMode: { is: "INSTALLMENTS", why: "spread" },
	keepInWealth: { is: false, why: "moved_in" },
	budgetEnvelopeId: { is: null, why: "envelope" },
	movedInAt: { is: null, why: "moved_in" },
	planBatchId: { is: null, why: "plan" },
	rateType: "said",
	homeCurrency: "booked",
	homeRate: "booked",
	homeAmount: "booked",
	importFingerprint: { is: null, why: "import" },
};
const placeOf = (column: string): Place | undefined =>
	Object.hasOwn(COLUMNS, column) ? COLUMNS[column as Column] : undefined;

/** Tables whose rows say that an account moved. */
const ACCOUNT: readonly string[] = [
	"AccountLeg",
	"Transfer",
	"WealthTransfer",
	"AssetAccount",
	"AssetSnapshot",
];
/** Or that somebody else has a part in it. */
const isShared = (table: string) =>
	table !== "User" &&
	(SEALED_COLUMNS_MODELS as readonly string[]).includes(table);

/** A choice that is one plain outgoing expense. */
export interface PlainExpense {
	id: string;
	change: "added" | "edited";
	/** The row as this phone had it. */
	mine: Row;
	/** Of an edit: the row the server had when the loss was found. */
	was: Row | null;
	/** Of an edit: the columns that were changed and that the form says. */
	columns: readonly string[];
}
export type Plain =
	| { ok: true; expense: PlainExpense }
	| { ok: false; why: NotPlain };

const not = (why: NotPlain): Plain => ({ ok: false, why });

/** What of this row the form cannot say; undefined for nothing. */
function unsaidIn(row: Row, isAll: boolean): NotPlain | undefined {
	const names = Object.keys(COLUMNS);
	if (Object.keys(row).length !== names.length) return "unknown_column";
	for (const column of names) {
		if (!Object.hasOwn(row, column)) return "unknown_column";
		const place = placeOf(column);
		if (typeof place !== "object" || !(isAll || place.always)) continue;
		if (row[column] !== place.is) return place.why;
	}
	return undefined;
}

/** What several rows are, by the first that says why they are more than an expense. */
function whyMore(rows: readonly SetAsideRow[]): NotPlain {
	if (rows.some(({ table }) => ACCOUNT.includes(table))) return "account";
	if (rows.some(({ table }) => isShared(table))) return "shared";
	return rows.length > 1 ? "several" : "other_record";
}

/**
 * Whether a choice is one plain outgoing expense, or why not. The one place that
 * says so. Whatever it does not know is none.
 */
export function plainExpenseOf({
	rows,
	counts,
}: Pick<Aside, "rows" | "counts">): Plain {
	// A frozen value of a budget is made again by whoever reads the budget.
	const [row, ...others] = rows.filter((r) => !MADE_AGAIN.includes(r.table));
	if (!row || others.length > 0 || row.table !== "Expense")
		return not(row ? whyMore([row, ...others]) : "no_copy");
	// An account it says something of was moved by it.
	if (counts && counts.length > 0) return not("account");
	const { change, rowId, mine, was } = row;
	if (change === "removed") return not("deletion");
	const isNew = change === "added";
	if (!mine || mine.id !== rowId || (!isNew && (!was || !row.columns)))
		return not("no_copy");
	const unsaid =
		unsaidIn(mine, isNew) ?? (was ? unsaidIn(was, false) : undefined);
	if (unsaid) return not(unsaid);

	const listed = isNew ? [] : (row.columns ?? []);
	const places = listed.map(placeOf);
	const columns = listed.filter((_, i) => places[i] === "said");
	if (places.some((p) => p === undefined || typeof p === "object"))
		return not("other_change");
	if (!isNew && columns.length === 0) return not("other_change");

	if ([mine, was].some((r) => r?.rateType === CUSTOM_RATE_TYPE))
		return not("typed_rate");
	const expense = { id: rowId, change, mine, was: isNew ? null : was, columns };
	return lacksRate(expense, mine.homeCurrency)
		? not("unnamed_rate")
		: { ok: true, expense };
}

/**
 * Whether it needs a rate into `home` and has no name for one: the server would
 * take the person's usual one. Asked again with the home of now, as that may be
 * another one than the expense was booked in.
 */
export function lacksRate(
	{ change, mine, columns }: PlainExpense,
	home: unknown,
): boolean {
	const hasNewCurrency = change === "added" || columns.includes("currency");
	const needsRate = hasNewCurrency || columns.includes("rateType");
	const isAtHome = hasNewCurrency && mine.currency === home;
	return needsRate && !isAtHome && mine.rateType === null;
}

/** The expense as `GET /expenses/{id}` answers it, as far as this reads it. */
export interface ExpenseNow {
	id: string;
	kind: string;
	title: string;
	amount: { minor: number; currency: string };
	rateType: string | null;
	date: string;
	categoryId: string | null;
	location: string | null;
	description: string | null;
	amortizeOver: number | null;
	excludeFromAnalytics: boolean;
	updatedAt: string;
}
/** With its amount to the last digit; null when nobody can say it. */
export type ExactNow = ExpenseNow & { exact: string | null };

const textOf = (value: unknown) => (typeof value === "string" ? value : null);
const minorOf = (row: Row) => toMinor(String(row.amount), String(row.currency));

/** How the server's answer reads each column a person says, from the row as it is stored. `zone`: the one the server reads days in. */
const asAnswered = (row: Row, column: string, zone: string): unknown => {
	if (column === "date") return dayKey(new Date(String(row.date)), zone);
	// Left out when it is empty, so it comes back as nothing.
	return typeof row[column] === "boolean" ? row[column] : row[column] || null;
};
const answered = (now: ExpenseNow, column: string): unknown => {
	if (column === "currency") return now.amount.currency;
	const value = now[column as keyof ExpenseNow];
	return typeof value === "boolean" ? value : value || null;
};
/** 150 pesos are not the 150 dollars that were lost, nor is 10.12 the 10.125 that the server answers as 10.12 too. */
const isSameAmount = ({ amount, exact }: ExactNow, row: Row): boolean =>
	exact !== null &&
	amount.currency === row.currency &&
	dec(exact).eq(dec(String(row.amount)));
const isSame = (now: ExactNow, row: Row, column: string, zone: string) =>
	column === "amount"
		? isSameAmount(now, row)
		: answered(now, column) === asAnswered(row, column, zone);

const SAID = (Object.keys(COLUMNS) as Column[]).filter(
	(c) => COLUMNS[c] === "said",
);

/** Whether the server's row says all that this phone's did. Not the name of its rate: the server names the one it booked. */
const isAllOf = (
	{ mine }: PlainExpense,
	now: ExactNow,
	zone: string,
): boolean => SAID.every((c) => c === "rateType" || isSame(now, mine, c, zone));

/** With that too: a change that was made over this phone's row says nothing else of the server's. */
export const isExactly = (
	expense: PlainExpense,
	now: ExactNow,
	zone: string,
): boolean =>
	isAllOf(expense, now, zone) && isSame(now, expense.mine, "rateType", zone);

/**
 * Whether the server's row is what the choice would make of it, whoever did
 * that: this phone, whose answer was lost, or another one. A row that is there
 * under the id of a lost one and says something else is not.
 */
export const isKeptIn = (
	expense: PlainExpense,
	now: ExactNow,
	zone: string,
): boolean =>
	expense.change === "added"
		? now.kind === "expense" && isAllOf(expense, now, zone)
		: expense.columns.every((c) => isSame(now, expense.mine, c, zone));

/**
 * Whether somebody gave a field of the lost change another value since: the
 * server's row says neither what it said when the loss was found nor what was
 * lost. A lost value never goes over a newer one.
 */
export const isNewerIn = (
	{ mine, was, columns }: PlainExpense,
	now: ExactNow,
	zone: string,
): boolean =>
	columns.some(
		(c) => !isSame(now, mine, c, zone) && !(was && isSame(now, was, c, zone)),
	);

/** Whether an update can say this row without losing any of it: not a spread one, nor one with a typed rate. */
export const isPlainNow = (now: ExpenseNow): boolean =>
	now.kind === "expense" &&
	now.amortizeOver === null &&
	now.rateType !== CUSTOM_RATE_TYPE;

/**
 * Whether an amount and a currency that belong together would come apart: one
 * of them is the choice's, and somebody changed the other on the server since.
 */
export function comesApart(
	{ was, mine, columns }: PlainExpense,
	now: ExpenseNow,
): boolean {
	if (
		!was ||
		!["amount", "currency", "rateType"].some((c) => columns.includes(c))
	)
		return false;
	const { currency, minor } = now.amount;
	if (currency === mine.currency) return false;
	if (currency !== was.currency) return true;
	return (
		columns.includes("currency") &&
		!columns.includes("amount") &&
		minor !== minorOf(was)
	);
}

/**
 * The amounts the server's row can have, as its answer is rounded to the
 * currency's smallest unit and the row need not be: a sure one, or some to ask
 * about. Sure is the one this phone was given while the row is the same version.
 * The lost one is too, where the answer says it, it has no finer digits, the row
 * of before reads as another, and it is all that was lost: whatever finer amount
 * the row has then, nothing is written over it.
 */
export function amountsOf(
	{ change, mine, was, columns }: PlainExpense,
	{ amount: { minor, currency }, updatedAt }: ExpenseNow,
): { sure: string } | { maybe: string[] } {
	const textIn = (row: Row) => dec(String(row.amount)).toFixed();
	if (was?.updatedAt === updatedAt) return { sure: textIn(was) };
	const reads = (row: Row) =>
		row.currency === currency && minorOf(row) === minor;
	const plain = fromMinor(minor, currency).toFixed();
	const old = was && reads(was) ? [textIn(was)] : [];
	const isLost = change === "added" || columns.includes("amount");
	const lost = isLost && reads(mine) ? [textIn(mine)] : [];
	const isAll = change === "added" || columns.length === 1;
	if (isAll && old.length === 0 && lost[0] === plain) return { sure: plain };
	return { maybe: [...new Set([...old, ...lost, plain])] };
}

interface Account {
	zone: string;
	home: string;
}
/** A row that says all of the form, as the domain's one owner of that body takes it. No typed rate gets here. */
const bodyOf = (row: Row, { zone, home }: Account): PutBody =>
	putBodyOf(
		{
			title: String(row.title),
			amount: String(row.amount),
			currency: String(row.currency),
			date: new Date(String(row.date)),
			categoryId: textOf(row.categoryId),
			location: textOf(row.location),
			description: textOf(row.description),
			excludeFromAnalytics: row.excludeFromAnalytics === true,
			isAmortizedParent: false,
			exchangeRate: "0",
			pricingSource: null,
			rateType: textOf(row.rateType),
			homeRate: null,
			homeCurrency: null,
		},
		zone,
		home,
	);

/** `expenses.create` for an expense the server does not have. */
export const createOf = ({ id, mine }: PlainExpense, account: Account) => ({
	id,
	...bodyOf(mine, account),
});

/**
 * `expenses.update` for one it has: every field as the server has it now, with
 * the changed ones of the choice in their place. A field left out is cleared, so
 * all of them are said.
 */
export function updateOf(
	{ id, mine, columns }: PlainExpense,
	now: ExpenseNow,
	/** The one of the row now, exactly; the choice's own goes in its place. */
	amount: string,
	account: Account,
) {
	const row: Row = {
		...now,
		amount,
		currency: now.amount.currency,
		date: parseDateOnlyIn(now.date, account.zone).toISOString(),
	};
	for (const column of columns) row[column] = mine[column];
	return { id, ...bodyOf(row, account), expectedUpdatedAt: now.updatedAt };
}
