// Balances beside a good copy that is older than what was lost.
//
// A balance follows from the legs of its account, so an old copy of one is
// never written back as it is: it is moved by the legs that changed since. The
// other way round, an account the server gave is newer than an old copy of a
// leg, and is right: the leg takes the amount that makes the two agree. What
// was held before a pull agreed, so what changed in the pull is all there is to
// work from.
import {
	applyLegs,
	type LegChange,
	type LegSnapshot,
} from "@retrospend/domain/accounts/apply-legs";
import {
	type AssetType,
	balanceEffect,
	cappedCounted,
} from "@retrospend/domain/accounts/places";
import { dec } from "@retrospend/domain/precise-decimal";
import {
	legAccount,
	legSnapshot,
	moneyOf,
	movingLeg,
	usdText,
	wholesOf,
} from "./aside";
import { type Held, type Merged, sameContent } from "./held";
import { isGivenUp, type Payload } from "./records";
import type { FullRow } from "./types";

type Row = FullRow["row"];
type Changed = Merged["changed"];
type Records = ReadonlyMap<string, Held>;

/** The phone shows its own copy, and the server has a newer version that nobody can use or that knew less. */
const isOwnCopy = (held: Held | null | undefined): boolean =>
	!!held?.p &&
	held.s > held.v &&
	(held.fix === "put_back" ||
		held.bad === "altered" ||
		held.bad === "unreadable");

const rowOf = (held: Held | null | undefined, table: string): Row | null =>
	held?.p?.table === table && held.p.row ? (held.p.row as Row) : null;
const withRow = (held: Held, row: Row): Held => ({
	...held,
	p: { ...held.p, row } as Payload,
});
/** Its content was not known, so what it moved was not either. */
const wasUnknown = (held: Held | undefined) =>
	!!held && (isGivenUp(held.p) || !held.p);

export function mendMoney(
	records: Records,
	changed: Changed,
	idOf: (table: string, id: string) => string,
): void {
	const now = (id: string) =>
		(changed.has(id) ? changed.get(id) : records.get(id)) ?? undefined;
	const own = [...new Set([...records.keys(), ...changed.keys()])].filter(
		(id) => isOwnCopy(now(id)),
	);
	const accounts = new Set<string>();
	for (const id of own) {
		dropWithWhole(id, now(id) as Held, changed, (table, row) =>
			now(idOf(table, row)),
		);
		const row = (now(id)?.p?.row ?? records.get(id)?.p?.row) as Row | undefined;
		const table = now(id)?.p?.table;
		if (table === "AssetAccount" && row) accounts.add(String(row.id));
		if ((table === "AccountLeg" || table === "AssetSnapshot") && row?.accountId)
			accounts.add(String(row.accountId));
	}
	// One that waits to be corrected, and was written by somebody meanwhile.
	for (const id of changed.keys()) {
		const was = records.get(id);
		const row = was?.fix === "rewrite" && rowOf(was, "AssetAccount");
		if (row) accounts.add(String(row.id));
	}
	for (const account of accounts)
		mendAccount(account, idOf("AssetAccount", account), records, changed);
}

/** Part of a row somebody deleted since: it goes with it, as the database would have done. */
function dropWithWhole(
	id: string,
	held: Held,
	changed: Changed,
	find: (table: string, id: string) => Held | undefined,
): void {
	const { table, row, times } = held.p as Payload;
	if (held.fix !== "put_back" || !row) return;
	const rowId = String((row as Row).id);
	const isGone = wholesOf({
		table: table as "AccountLeg",
		mine: row as Row,
		was: null,
	}).some((name) => {
		const at = name.indexOf(":");
		const whole = find(name.slice(0, at), name.slice(at + 1))?.p;
		return whole?.deleted === true && !isGivenUp(whole);
	});
	if (!isGone) return;
	const p = { table, id: rowId, deleted: true, times } as Payload;
	changed.set(id, { ...held, p });
}

/** Every leg of the account that came, went or changed. */
function movesOf(
	account: string,
	records: Records,
	changed: Changed,
): LegChange[] {
	return [...changed].flatMap(([id, next]): LegChange[] => {
		const before = records.get(id);
		if (wasUnknown(before)) return [];
		const [old, leg] = [
			rowOf(before, "AccountLeg"),
			rowOf(next, "AccountLeg"),
		].map((row) => (row?.accountId === account ? row : null));
		// Taken off and put on again it would not end where it was: the units an
		// account counts never go below nothing.
		if (old && leg)
			return sameContent(old as Payload, leg as Payload)
				? []
				: [{ op: "update", old: movingLeg(old), next: movingLeg(leg) }];
		if (old) return [{ op: "delete", leg: movingLeg(old) }];
		return leg ? [{ op: "insert", leg: movingLeg(leg) }] : [];
	});
}

/** The units that transfers took from the account or brought: their rows say how many, not their legs. */
function unitsMoved(
	account: string,
	records: Records,
	changed: Changed,
): ReturnType<typeof dec> {
	const by = (row: Row | null) =>
		dec(
			row?.toAccountId === account ? String(row.countedToUnits ?? 0) : 0,
		).minus(
			row?.fromAccountId === account ? String(row.countedFromUnits ?? 0) : 0,
		);
	let moved = dec(0);
	for (const [id, next] of changed) {
		const before = records.get(id);
		if (wasUnknown(before)) continue;
		moved = moved
			.plus(by(rowOf(next, "Transfer")))
			.minus(by(rowOf(before, "Transfer")));
	}
	return moved;
}

function mendAccount(
	account: string,
	id: string,
	records: Records,
	changed: Changed,
): void {
	const now = (record: string) =>
		(changed.has(record) ? changed.get(record) : records.get(record)) ??
		undefined;
	const [before, shown] = [records.get(id), now(id)];
	const [was, row] = [
		rowOf(before, "AssetAccount"),
		rowOf(shown, "AssetAccount"),
	];
	if (!was || !row || !shown) return;
	const snapshots = [...records].flatMap(([record, held]) => {
		const snapshot = rowOf(held, "AssetSnapshot");
		return snapshot?.accountId === account && isOwnCopy(now(record))
			? [{ record, row: snapshot }]
			: [];
	});
	const moves = movesOf(account, records, changed);
	const after = applyLegs(
		{
			accounts: new Map([[account, legAccount(was)]]),
			snapshots: snapshots.map((s) => legSnapshot(s.row)),
		},
		moves,
	);
	for (const [i, s] of snapshots.entries())
		if (moves.length > 0)
			changed.set(
				s.record,
				withRow(now(s.record) as Held, {
					...s.row,
					...usdText(after.snapshots[i] as LegSnapshot),
				}),
			);
	const money = after.accounts.get(account);
	if (!money) return;
	const apart = dec(String(row.balance)).minus(dec(money.balance));
	if (isOwnCopy(shown)) {
		const units = unitsMoved(account, records, changed);
		if (moves.length === 0 && units.isZero()) return;
		const counted = dec(money.countedUnits).plus(units);
		const countedUnits = cappedCounted(
			String(row.type),
			counted.isNegative() ? dec(0) : counted,
			dec(money.balance),
		).toFixed();
		const { balance } = moneyOf(money);
		changed.set(id, withRow(shown, { ...row, balance, countedUnits }));
		return;
	}
	// What a row nobody here ever read moved cannot be told from the rest.
	const isGuess = [...changed.values()].some((held) => held?.bad && !held.p);
	if (apart.isZero() || isGuess) return;
	const effect = balanceEffect(String(row.type) as AssetType, apart);
	if (
		fitLeg(
			account,
			effect,
			[...records.keys(), ...changed.keys()],
			now,
			changed,
		)
	)
		return;
	// No leg is behind it: one that went with its expense was never taken off.
	const isOff =
		before?.fix === "rewrite" || moves.some((m) => m.op === "delete");
	if (!isOff) return;
	const { balance } = moneyOf(money);
	changed.set(id, {
		...withRow(shown, { ...row, balance }),
		theirs: shown.theirs ?? (shown.p as Payload),
		fix: "rewrite",
	});
}

/** Gives the first old copy of a leg of the account what it lacks; false when there is none. */
function fitLeg(
	account: string,
	lacks: ReturnType<typeof dec>,
	ids: readonly string[],
	now: (id: string) => Held | undefined,
	changed: Changed,
): boolean {
	for (const id of new Set(ids)) {
		const held = now(id);
		const row = rowOf(held, "AccountLeg");
		if (!held || !row || row.accountId !== account || !isOwnCopy(held))
			continue;
		const old = dec(String(row.amount));
		const amount = old.plus(lacks);
		const { homeAmount } = row;
		const home =
			homeAmount === null || homeAmount === undefined || old.isZero()
				? null
				: dec(String(homeAmount)).mul(amount).div(old).toDecimalPlaces(8);
		changed.set(
			id,
			withRow(held, {
				...row,
				amount: amount.toFixed(),
				homeAmount: home?.toFixed() ?? null,
			}),
		);
		return true;
	}
	return false;
}
