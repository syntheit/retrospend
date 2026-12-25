// Columns no person writes, so a difference in them is never something a phone
// has and the server lacks: the ones the leg trigger moves (read off the
// domain's port of it, not listed here), and what the rows keep for
// themselves. device-sync/test/derived.test.ts holds the first to the trigger
// of the device database.
import type { RecordModel } from "@retrospend/api-contract/protection-inventory";
import { applyLegs } from "@retrospend/domain/accounts/apply-legs";

const DAY = new Date(0);

/** What one leg changes in an account and in a snapshot of it. */
function movedByLegs(): Partial<Record<RecordModel, readonly string[]>> {
	const account = {
		type: "CASH",
		currency: "USD",
		balance: "1",
		countedUnits: "0",
		exchangeRate: null,
	};
	const snapshot = {
		id: "snapshot",
		accountId: "account",
		date: DAY,
		balance: "1",
		balanceInUSD: "1",
		currency: "USD",
		recordedAt: DAY,
	};
	const leg = {
		accountId: "account",
		amount: "1",
		date: DAY,
		createdAt: DAY,
		source: "TRANSFER" as const,
		countedUnits: "1",
	};
	const after = applyLegs(
		{ accounts: new Map([["account", account]]), snapshots: [snapshot] },
		[{ op: "insert", leg }],
	);
	const changed = (before: object, now: object | undefined) =>
		Object.entries(now ?? {})
			.filter(([k, v]) => String(v) !== String(before[k as keyof object]))
			.map(([k]) => k);
	return {
		AssetAccount: changed(account, after.accounts.get("account")),
		AssetSnapshot: changed(snapshot, after.snapshots[0]),
	};
}
export const LEG_MOVES = movedByLegs();

/** Marks of a row about itself: when it was made and written, how often, what to compute again. */
const OWN_MARKS: readonly string[] = ["createdAt", "updatedAt", "version"];
const BOOK_MARKS: readonly string[] = ["dirtyFromMonth", "lastOpenedAt"];

/** Whether the column follows from something else, so that nobody can have changed it. */
export const follows = (table: string, column: string): boolean =>
	OWN_MARKS.includes(column) ||
	(table === "BudgetBook" && BOOK_MARKS.includes(column)) ||
	(LEG_MOVES[table as RecordModel]?.includes(column) ?? false);
