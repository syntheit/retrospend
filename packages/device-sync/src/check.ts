// The accounts whose balance the person has to check (mend.ts), as issues.
import { type AssetType, inBudget } from "@retrospend/domain/accounts/places";
import { dec } from "@retrospend/domain/precise-decimal";
import type { Core } from "./core";
import { isAsking, toCheck } from "./mend";
import type { FullRow, Issue } from "./types";

type Row = FullRow["row"];

/**
 * Whether the person's word on a balance counts now. Not while the account's
 * own record has an issue, which shares its id and is settled first, nor while
 * the vault does not add up: a restore may still take legs that are in it. Nor
 * without the keys, which it takes to tell.
 */
export const canConfirm = (
	{ host, held, isSound }: Core,
	id: string,
): boolean => !held.problems.has(id) && host.keys() !== null && isSound();

export function balancesToCheck(core: Core): Issue[] {
	const { held, rows } = core;
	const asked = [...held.records].flatMap(([id, record]) => {
		const row = isAsking(record) ? toCheck(record) : null;
		return row ? [{ id, row }] : [];
	});
	if (asked.length === 0) return [];
	const book = [...held.records.values()].flatMap(({ p }) =>
		p?.table === "BudgetBook" && (p.row as Row | undefined)?.isPersonal
			? [p.row as Row]
			: [],
	)[0];
	const home = rows.homeCurrency();
	return asked.map(({ id, row }) => {
		const account = {
			type: String(row.type) as AssetType,
			currency: String(row.currency),
			inBudget: row.inBudget as boolean | null,
		};
		const isCounted =
			inBudget(account, home) || !dec(String(row.countedUnits)).isZero();
		return {
			id,
			kind: "check_balance",
			account: { id: String(row.id), name: String(row.name) },
			budget:
				book && isCounted
					? { id: String(book.id), name: String(book.name) }
					: null,
			discarding: canConfirm(core, id) ? "confirms" : "refused",
		};
	});
}
