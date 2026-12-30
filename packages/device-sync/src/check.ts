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
const canConfirm = ({ host, held, proof }: Core, id: string): boolean =>
	!held.problems.has(id) && host.keys() !== null && proof() !== null;

/** What a word on a balance is about: what each of these accounts holds and counts, and every leg in it. */
function printsOf(
	{ held: { records }, print }: Core,
	accounts: readonly Row[],
): Map<unknown, string> {
	const legs = new Map(accounts.map(({ id }) => [id, [] as string[]]));
	for (const { p } of records.values()) {
		const leg = p?.table === "AccountLeg" && (p.row as Row | undefined);
		if (leg) legs.get(leg.accountId as string)?.push(`${leg.id} ${leg.amount}`);
	}
	return new Map(
		accounts.map(({ id, balance, countedUnits }) => {
			const all = (legs.get(id) ?? []).sort();
			const held = { balance: `${balance}`, counted: `${countedUnits}` };
			return [id, print({ ...held, legs: all })];
		}),
	);
}

type BalanceToCheck = Extract<Issue, { kind: "check_balance" }>;
export function balancesToCheck(core: Core): BalanceToCheck[] {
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
	const prints = printsOf(
		core,
		asked.map(({ row }) => row),
	);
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
			seen: prints.get(row.id) ?? "",
		};
	});
}
