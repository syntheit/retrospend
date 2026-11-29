/**
 * The columns the device and the server must hold equal for an envelope, one
 * comparison per column. The one owner: the conformance suite (device against
 * server, row by row) and the write compare (a booked entry against the row a
 * pull brought) both read it. A column added to the row type fails to compile
 * until it is named here.
 */
import type { TableRows } from "./port";
import { byKey, type Columns, decimal, exact, instant } from "./wealth-columns";

type EnvelopeRow = TableRows["envelopes"];

export const ENVELOPE_COLUMNS: Columns<EnvelopeRow> = {
	id: byKey,
	bookId: exact,
	groupId: exact,
	name: exact,
	icon: exact,
	color: exact,
	kind: exact,
	sortOrder: exact,
	// Decimals by value: the device books "1500", a pull may bring "1500.00".
	targetAmount: decimal,
	targetMode: exact,
	targetCadence: exact,
	targetMonthlyAmount: decimal,
	targetCurrency: exact,
	targetDueDate: instant,
	targetRepeat: exact,
	targetStartMonth: exact,
	targetTemplateId: exact,
	targetLiabilityId: exact,
	leftoverRule: exact,
	leftoverSweepToId: exact,
	wealthAccountId: exact,
	wealthDedicated: exact,
	archivedAt: instant,
	version: exact,
};

/**
 * Left out of the write compare, and why: the name (the device keeps none
 * outside its store, envelope-rows.ts), the version (the ack names it, and the
 * compare skips a row at another version instead of comparing it), the start
 * month of a target (the server's call at send: its own current month, so a
 * month that turned between booking and send moves it) and the sort order of a
 * regroup (the server puts the envelope last in its group at send).
 */
export const ENVELOPE_NOT_COMPARED: readonly string[] = [
	"name",
	"version",
	"targetStartMonth",
	"sortOrder",
];

/** The names of the columns that differ between two envelope rows, leaving out `skip`. A column missing reads as null. */
export function differingEnvelopeColumns(
	a: object,
	b: object,
	skip: readonly string[] = [],
): string[] {
	const row = (r: object) => r as Record<string, unknown>;
	return Object.keys(ENVELOPE_COLUMNS).filter(
		(k) =>
			!skip.includes(k) &&
			!(
				ENVELOPE_COLUMNS[k as keyof EnvelopeRow] as (
					x: unknown,
					y: unknown,
				) => boolean
			)(row(a)[k] ?? null, row(b)[k] ?? null),
	);
}
