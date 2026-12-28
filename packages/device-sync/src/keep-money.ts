// The money a Keep moves: the balance of an account that comes back, of one whose
// typed balance is kept, and the balance recorded on a day.
import {
	applyLegs,
	type LegAccount,
	type LegChange,
	type LegSnapshot,
} from "@retrospend/domain/accounts/apply-legs";
import {
	type AssetType,
	balanceEffect,
} from "@retrospend/domain/accounts/places";
import { dec } from "@retrospend/domain/precise-decimal";
import { balanceWith, legAccount, moneyOf, movingLeg } from "./aside";
import {
	CannotKeep,
	type IsUnknown,
	missing,
	type Row,
	type Tables,
} from "./keep-tables";

/** A copy of an account is of before its entries. The legs that are there without it moved it all the same, and no trigger fires for them again; what it counts comes last (counted.ts). */
export async function withItsLegs(tables: Tables, account: Row): Promise<Row> {
	const legs = await tables.all("AccountLeg", { accountId: account.id });
	const balance = balanceWith(account, legs, "insert");
	return { ...account, balance, countedUnits: "0" };
}

/** An account with its snapshots, as the domain moves them. */
async function moneyAt(tables: Tables, accountId: string) {
	const account = await tables.find("AssetAccount", { id: accountId });
	const snapshots = await tables.all("AssetSnapshot", { accountId });
	return account && { account, snapshots };
}
const legSnapshot = (row: Row): LegSnapshot => ({
	id: String(row.id),
	accountId: String(row.accountId),
	date: new Date(row.date as string),
	balance: String(row.balance),
	balanceInUSD: String(row.balanceInUSD),
	currency: row.currency as string | null,
	recordedAt: new Date(row.recordedAt as string),
});
const usdText = (row: LegSnapshot) => ({
	balance: dec(row.balance).toFixed(),
	balanceInUSD: dec(row.balanceInUSD).toFixed(),
});

/**
 * Whether the money of a lost leg is in its account already by another leg. An
 * expense has one leg, and a transfer one in each account and one for its fee:
 * the app's undo of a deletion writes them again under new ids. One that moves
 * other money was somebody's doing since, and beside it the lost leg would move
 * the money of one entry twice.
 */
export async function isMovedAlready(
	tables: Tables,
	leg: Row,
): Promise<boolean> {
	const { transferId, expenseId, accountId } = leg;
	if (!accountId || (!transferId && !expenseId)) return false;
	const legs = await tables.all("AccountLeg", { transferId, expenseId });
	const other = legs.find(
		(one) =>
			one.id !== leg.id &&
			(expenseId || one.accountId === accountId),
	);
	if (!other) return false;
	const isSame =
		other.accountId === accountId &&
		other.currency === leg.currency &&
		dec(String(other.amount)).eq(String(leg.amount));
	if (!isSame) throw new CannotKeep("changed_since");
	return true;
}

/** Moves the balance by the leg of a typed balance, which the trigger leaves to the one who writes it. */
export async function typedLeg(
	tables: Tables,
	leg: Row,
	op: "insert" | "delete",
	at: string,
): Promise<void> {
	if (leg.source !== "BALANCE_UPDATE" || !leg.accountId) return;
	const id = String(leg.accountId);
	const money = await moneyAt(tables, id);
	if (!money) return;
	const after = applyLegs(
		{
			accounts: new Map([[id, legAccount(money.account)]]),
			snapshots: money.snapshots.map(legSnapshot),
		},
		[{ op, leg: { ...movingLeg(leg), countedUnits: "0" } }],
	);
	const account = moneyOf(after.accounts.get(id) as LegAccount);
	await tables.write(
		"AssetAccount",
		{ ...money.account, ...account },
		["balance", "countedUnits"],
		at,
	);
	for (const [i, row] of money.snapshots.entries())
		await tables.write(
			"AssetSnapshot",
			{ ...row, ...usdText(after.snapshots[i] as LegSnapshot) },
			["balance", "balanceInUSD"],
			at,
		);
}

/**
 * Records a balance of a day again. It says what the account held then: what it
 * holds now, less the legs of a later day and the ones made after it was
 * recorded. Its worth in USD moves with it, by the domain's rule.
 */
export async function setSnapshot(
	tables: Tables,
	mine: Row,
	isUnknown: IsUnknown,
): Promise<void> {
	const { accountId, date } = mine;
	const id = String(accountId);
	const money = await moneyAt(tables, id);
	if (!money) throw missing(isUnknown, "AssetAccount", { id });
	const sameDay = money.snapshots.find((s) => s.date === date);
	// The day has this one or a newer one already.
	if (sameDay && String(sameDay.recordedAt) >= String(mine.recordedAt)) return;
	const outside = (await tables.all("AccountLeg", { accountId })).filter(
		(leg) =>
			String(leg.date) > String(date) ||
			String(leg.createdAt) > String(mine.recordedAt),
	);
	const then = applyLegs(
		{ accounts: new Map([[id, legAccount(money.account)]]), snapshots: [] },
		outside.map((leg): LegChange => ({ op: "delete", leg: movingLeg(leg) })),
	).accounts.get(id) as LegAccount;
	const apart = dec(then.balance).minus(dec(String(mine.balance)));
	const own = legSnapshot(mine);
	const moved = applyLegs(
		{
			accounts: new Map([[id, legAccount(money.account)]]),
			snapshots: [
				own,
				...money.snapshots.filter((s) => s !== sameDay).map(legSnapshot),
			],
		},
		[
			{
				op: "insert",
				leg: {
					accountId: id,
					amount: balanceEffect(money.account.type as AssetType, apart),
					date: own.date,
					createdAt: own.recordedAt,
					source: "TRANSFER",
					countedUnits: "0",
				},
			},
		],
	).snapshots[0] as LegSnapshot;
	const row = { ...mine, ...(apart.isZero() ? {} : usdText(moved)) };
	if (!sameDay) return void (await tables.create("AssetSnapshot", row));
	const next = { ...row, id: sameDay.id };
	const columns = Object.keys(row).filter((c) => c !== "id");
	await tables.write("AssetSnapshot", next, columns, String(mine.recordedAt));
}
