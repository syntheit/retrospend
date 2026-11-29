/**
 * A device store's rows for the movement tests: the budget figures' ARS book
 * (Buenos Aires, UTC-3, the month starting on the 5th, blue 1 USD = 1,500 ARS)
 * with the budget snapshot a pull's gate passed. Test help only.
 *
 * Clock 2026-11-14T15:00Z: the current budget month is 202611 (Nov 5 to Dec 4),
 * the next 202612, the previous 202610. Rows, all Dining unless said:
 *   starting money ARS 1,000,000.00 (Nov 5)
 *   ARS 30,000.00                     (Nov 6)
 *   USD 10 booked at ARS 14,500.00    (Nov 7)
 * so, in minor units: To assign 100_000_000, Dining spent 4_450_000, Dining
 * Left -4_450_000, Rent and Spending 0.
 */
import { bookValuationKey } from "@retrospend/domain/envelope/book-valuation-key";
import { fixtureRow } from "./fixtures";
import type { TableName, TableRows } from "./port";

export const NOW = new Date("2026-11-14T15:00:00Z");
export const ZONE = "America/Argentina/Buenos_Aires";
export const USER = "u1";
export const THIS = 202611;
export const NEXT = 202612;
export const LAST = 202610;

type Rows = { [T in TableName]: TableRows[T][] };

const at = (iso: string) => new Date(iso);

const empty = (): Rows => ({
	bookPeriods: [],
	budgetBooks: [],
	budgetReset: [],
	budgetMovements: [],
	budgetSnapshot: [],
	budgetSnapshotPending: [],
	envelopeCategories: [],
	envelopeGroups: [],
	envelopes: [],
	monthCloses: [],
	payoffPlans: [],
	transfers: [],
	wealthTransfers: [],
	categories: [],
	owed: [],
	rateSwitches: [],
	rateSync: [],
	snapshots: [],
	settings: [],
	rates: [],
	expenses: [],
	shares: [],
	accounts: [],
	legs: [],
	recurringTemplates: [],
});

export interface WorldOptions {
	/** The book's style (default SAVE_FIRST). */
	style?: string;
	pausedAt?: Date | null;
	/** The book began last month (202610), so the month turn needs last month's close. */
	startedLastMonth?: boolean;
	/** The previous month's close is on the device. */
	closed?: boolean;
	movements?: TableRows["budgetMovements"][];
	expenses?: TableRows["expenses"][];
}

export const expenseRow = (
	id: string,
	o: Partial<TableRows["expenses"]>,
): TableRows["expenses"] => ({
	...fixtureRow("expenses", id),
	categoryId: "cat-dining",
	categoryKind: "EXPENSE",
	amountInUSD: "1",
	homeCurrency: null,
	homeAmount: null,
	...o,
});

export const movementRow = (
	id: string,
	o: Partial<TableRows["budgetMovements"]>,
): TableRows["budgetMovements"] => ({
	...fixtureRow("budgetMovements", id),
	bookId: "book",
	month: THIS,
	fromEnvelopeId: null,
	toEnvelopeId: "dining",
	amount: "1000",
	kind: "ASSIGN",
	batchId: null,
	revertsId: null,
	sourceExpenseId: null,
	...o,
});

export function movementWorld(o: WorldOptions = {}): Rows {
	const startDate = o.startedLastMonth
		? at("2026-10-05T03:00:00Z")
		: at("2026-11-05T03:00:00Z");
	const startMonth = o.startedLastMonth ? LAST : THIS;
	const periods = [
		{
			id: "p1",
			bookId: "book",
			fromMonth: startMonth,
			startDay: 5,
			rateType: "blue",
		},
	];
	const envelope = (
		id: string,
		over: Partial<TableRows["envelopes"]>,
	): TableRows["envelopes"] => ({
		...fixtureRow("envelopes", id),
		bookId: "book",
		groupId: "bills",
		kind: "MONTHLY",
		targetAmount: null,
		targetMode: "REFILL",
		...over,
	});
	return {
		...empty(),
		categories: [
			{
				id: "cat-dining",
				kind: "EXPENSE",
				name: "Dining",
				color: "red",
				icon: null,
				excludeByDefault: false,
				version: 0,
			},
		],
		rates: [
			{
				id: "r1",
				currency: "ARS",
				type: "blue",
				rate: "1500",
				date: at("2026-10-01T00:00:00Z"),
			},
			{
				id: "r2",
				currency: "ARS",
				type: "official",
				rate: "1000",
				date: at("2026-10-01T00:00:00Z"),
			},
		],
		settings: [
			{
				...fixtureRow("settings", "user"),
				homeCurrency: "ARS",
				timeZone: ZONE,
			},
		],
		budgetBooks: [
			{
				...fixtureRow("budgetBooks", "book"),
				style: o.style ?? "SAVE_FIRST",
				pausedAt: o.pausedAt ?? null,
				timeZone: ZONE,
				startDate,
				startMonth,
				defaultEnvelopeId: "spending",
				startingBalanceExpenseId: "start",
			},
		],
		bookPeriods: periods,
		envelopeGroups: [
			{
				...fixtureRow("envelopeGroups", "bills"),
				bookId: "book",
				targetKind: "NONE",
				targetValue: null,
			},
		],
		envelopes: [
			envelope("rent", { name: "Rent" }),
			envelope("dining", { name: "Dining", sortOrder: 1 }),
			envelope("spending", { name: "Spending", sortOrder: 2 }),
		],
		envelopeCategories: [
			{
				id: "l1",
				bookId: "book",
				envelopeId: "dining",
				categoryId: "cat-dining",
			},
		],
		monthCloses: o.closed
			? [
					{
						id: "close-last",
						bookId: "book",
						month: LAST,
						summary: {
							envelopes: ["rent", "dining", "spending"].map((id) => ({
								id,
								rule: "CARRY",
								sweepToId: null,
							})),
						},
					},
				]
			: [],
		budgetMovements: o.movements ?? [],
		expenses: [
			expenseRow("start", {
				direction: "IN",
				entryKind: "STARTING_BALANCE",
				categoryId: null,
				categoryKind: null,
				currency: "ARS",
				amount: "1000000",
				homeCurrency: "ARS",
				homeAmount: "1000000",
				date: startDate,
			}),
			expenseRow("plain", {
				currency: "ARS",
				amount: "30000",
				homeCurrency: "ARS",
				homeAmount: "30000",
				date: at("2026-11-06T15:00:00Z"),
			}),
			expenseRow("booked", {
				currency: "USD",
				amount: "10",
				amountInUSD: "10",
				homeCurrency: "ARS",
				homeAmount: "14500",
				date: at("2026-11-07T15:00:00Z"),
			}),
			...(o.expenses ?? []),
		],
		budgetSnapshot: [
			{
				...fixtureRow("budgetSnapshot", "budget"),
				bookId: "book",
				valuationKey: bookValuationKey({
					currency: "ARS",
					timeZone: ZONE,
					startDate,
					periods,
				}),
			},
		],
	};
}
