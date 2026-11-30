/**
 * The device's frozen value upload set read from its own store (PR2; PR3 seals
 * and sends it). The rules of what may go are `collectFrozenUploads`
 * (frozen-sealed.ts); this only runs the loads that find the fresh values.
 */
import { closedIncomesFrom } from "@retrospend/domain/envelope/income-history";
import { loadBookFrom } from "@retrospend/domain/envelope/load-book";
import type { FreshValue } from "@retrospend/domain/envelope/valuer";
import {
	closedIncomeRows,
	planLooksAsDefault,
	storeBookSource,
} from "./budget-source";
import {
	collectFrozenUploads,
	type FrozenUpload,
	type SealedFrozenSource,
} from "./frozen-sealed";
import type { Reader } from "./port";

/**
 * What the device valued for the first time reading the book at `now`, as an
 * upload set: the default read, the plan cost's look when it differs, and the
 * closed months' income (the plan cost reads it), like the parity harness's
 * fresh list. Empty without a book, and empty while `sealed` holds nothing
 * (no id key, so no record id to send under). The source is read once, so both
 * loads and the collection see the same records. Throws BudgetUnreadable when the budget
 * cannot be read (no block held): the caller decides what that means.
 */
export async function deviceFrozenUploads(
	db: Reader,
	userId: string,
	now: Date,
	source: SealedFrozenSource,
): Promise<FrozenUpload[]> {
	const sealed = source();
	if (!sealed) return [];
	const looks = planLooksAsDefault(db, undefined)
		? (["default"] as const)
		: (["default", "plan"] as const);
	const fresh: FreshValue[] = [];
	let bookId: string | null = null;
	for (const look of looks) {
		const load = await loadBookFrom(
			storeBookSource(db, { userId, look, sealed }),
			{ now },
		);
		if (!load) return [];
		bookId = load.loaded.row.id;
		await closedIncomesFrom(
			async (w) => closedIncomeRows(db, undefined, w),
			load.loaded,
		);
		fresh.push(...load.loaded.valuer.fresh);
	}
	return bookId === null ? [] : collectFrozenUploads(fresh, bookId, sealed);
}
