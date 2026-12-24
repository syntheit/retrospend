/**
 * The database triggers a personal write relies on, over the memory tables.
 * account_leg_moves_balance is the domain's applyLegs; the version bumps and
 * budget_dirty marks are ports of their migrations.
 */
import { ACCOUNT_VERSION_COLUMNS } from "@retrospend/domain/accounts/version-columns";
import {
	applyLegs,
	type Leg,
	type LegAccount,
	type LegSnapshot,
} from "@retrospend/domain/accounts/apply-legs";
import type { View } from "./client";
import { select } from "./filter";
import { known, modelOf, type Row, type Table } from "./table";

export type Change = { model: string; old: Row | null; next: Row | null };

const moved = (cols: readonly string[], a: Row, b: Row) =>
	cols.some((c) => String(a[c] ?? null) !== String(b[c] ?? null) || (a[c] === null) !== (b[c] === null));
const CATEGORY = ["color", "icon", "excludeByDefault"];
const ENVELOPE = ["groupId", "icon", "color", "kind", "sortOrder", "targetAmount", "targetMode", "targetCadence", "targetMonthlyAmount", "targetCurrency", "targetDueDate", "targetRepeat", "targetStartMonth", "targetTemplateId", "targetLiabilityId", "leftoverRule", "leftoverSweepToId", "wealthAccountId", "wealthDedicated", "archivedAt"];

/** stamp_moves: an updatedAt always moves, so two writes in one millisecond differ. */
const STAMPED = new Set(["user", "session", "account", "verification", "expense", "recurring_template", "budget", "budget_book", "envelope_group", "envelope", "budget_draft", "income_rule", "income_rule_run", "payoff_plan", "app_settings", "needs_you_snooze", "system_status", "ai_usage", "shadow_profile", "shared_transaction", "split_participant", "payment", "fix_request", "project", "payment_method", "feedback", "push_device", "webhook", "protection_key_set"]);

export function beforeUpdate(model: string, old: Row, next: Row): Row {
	return versioned(model, old, STAMPED.has(modelOf(model).table) && (next.updatedAt as Date) <= (old.updatedAt as Date)
		? { ...next, updatedAt: new Date((old.updatedAt as Date).getTime() + 1) }
		: next);
}
function versioned(model: string, old: Row, next: Row): Row {
	const v = old.version as number;
	if (model === "AssetAccount") {
		const custom = next.exchangeRateType === "custom" && moved(["exchangeRate"], old, next);
		return moved(ACCOUNT_VERSION_COLUMNS, old, next) || custom ? { ...next, version: v + 1 } : next;
	}
	if (model === "Category" || model === "Envelope") {
		if ((next.version as number) < v)
			throw known("P2004", "A version cannot go down", { modelName: model });
		return moved(model === "Category" ? CATEGORY : ENVELOPE, old, next) && (next.version as number) <= v
			? { ...next, version: v + 1 }
			: next;
	}
	return next;
}

function zoneDay(at: Date, zone: string): [number, number, number] {
	const p = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
	return p.split("-").map(Number) as [number, number, number];
}
/** budget_dirty_month. */
function dirtyMonth(at: Date, zone: string, maxStart: number): number {
	const [y, m, d] = zoneDay(at, zone);
	let day = new Date(Date.UTC(y, m - 1, d - 1));
	if (day.getUTCDate() < maxStart)
		day = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), 0));
	return day.getUTCFullYear() * 100 + day.getUTCMonth() + 1;
}
const maxStartOf = (view: View, bookId: string) =>
	Math.max(1, ...select(view.state, modelOf("BookPeriod"), { bookId }).map((p) => p.startDay as number));

function dirtyAdd(view: View, bookId: unknown, from: number) {
	if (!(view.state.BudgetBook as Table).rows.has(String(bookId))) return;
	const m = modelOf("BudgetDirty");
	const marks = select(view.state, m, { bookId });
	const now = Date.now();
	if (marks.some((x) => (x.fromMonth as number) <= from && (x.createdAt as Date).getTime() === now)) return;
	let month = from;
	if (marks.length >= 20) {
		month = Math.min(from, ...marks.map((x) => x.fromMonth as number));
		view.remove(m, marks);
	}
	view.insert(m, { bookId, fromMonth: month });
}
function dirtyUser(view: View, userId: unknown, at: Date | null) {
	for (const b of select(view.state, modelOf("BudgetBook"), { createdById: userId, isPersonal: true }))
		dirtyAdd(view, b.id, at ? dirtyMonth(at, b.timeZone as string, maxStartOf(view, b.id as string)) : 0);
}

function moveLegs(view: View, changes: Change[]) {
	const accounts = modelOf("AssetAccount");
	const snapshots = modelOf("AssetSnapshot");
	for (const c of changes) {
		const ids = [...new Set([c.old?.accountId, c.next?.accountId].filter((x) => x))] as string[];
		const held = ids
			.map((id) => (view.state.AssetAccount as Table).rows.get(id))
			.filter((a): a is Row => a !== undefined);
		if (!held.length) continue;
		const snaps = select(view.state, snapshots, { accountId: { in: ids } });
		const after = applyLegs(
			{
				accounts: new Map(held.map((a) => [a.id as string, a as unknown as LegAccount])),
				snapshots: snaps as unknown as LegSnapshot[],
			},
			[
				c.old && c.next
					? { op: "update", old: c.old as unknown as Leg, next: c.next as unknown as Leg }
					: c.next
						? { op: "insert", leg: c.next as unknown as Leg }
						: { op: "delete", leg: c.old as unknown as Leg },
			],
		);
		// The trigger's UPDATE names only these columns: @updatedAt is Prisma's, so it stays.
		for (const a of held) {
			const n = after.accounts.get(a.id as string) as LegAccount;
			if (String(n.balance) !== String(a.balance) || String(n.countedUnits) !== String(a.countedUnits))
				view.update(accounts, a, { balance: n.balance, countedUnits: n.countedUnits, updatedAt: a.updatedAt });
		}
		after.snapshots.forEach((n, i) => {
			const s = snaps[i] as Row;
			if (String(n.balance) !== String(s.balance) || String(n.balanceInUSD) !== String(s.balanceInUSD))
				view.update(snapshots, s, { balance: n.balance, balanceInUSD: n.balanceInUSD });
		});
	}
}

export function afterStatement(view: View, changes: readonly Change[]) {
	const of = (model: string) => changes.filter((c) => c.model === model);
	const legs = of("AccountLeg");
	if (legs.length) moveLegs(view, legs);
	const first = new Map<unknown, Date>();
	for (const c of of("Expense"))
		for (const r of [c.old, c.next]) {
			if (!r) continue;
			const at = first.get(r.userId);
			if (!at || (r.date as Date) < at) first.set(r.userId, r.date as Date);
		}
	for (const [user, at] of first) dirtyUser(view, user, at);
	for (const c of of("Category"))
		if (c.old && c.next && c.old.kind !== c.next.kind) dirtyUser(view, c.next.userId, null);
	for (const c of of("WealthTransfer"))
		for (const r of [c.old, c.next])
			if (r) dirtyAdd(view, r.bookId, dirtyMonth(r.date as Date, "UTC", maxStartOf(view, r.bookId as string)));
	for (const c of of("ExchangeRate")) {
		if (!c.next || (c.old && (c.next.date as Date) >= (c.old.date as Date))) continue;
		for (const b of select(view.state, modelOf("BudgetBook"), { currency: c.next.currency }))
			dirtyAdd(view, b.id, dirtyMonth(c.next.date as Date, "UTC", maxStartOf(view, b.id as string)));
	}
}
