/**
 * The triggers of the held tables a write relies on, over the memory tables.
 * `PORTED` names each Postgres function ported here, `NOT_PORTED` each one
 * that is not and why. catalog.pg.test.ts reads the live catalog and fails on
 * a trigger in neither, or when a ported function's body changes.
 */
import {
	applyLegs,
	type Leg,
	type LegAccount,
	type LegChange,
	type LegSnapshot,
} from "@retrospend/domain/accounts/apply-legs";
import {
	ACCOUNT_VERSION_COLUMNS,
	ACCOUNT_VERSION_WHEN_RATE_TYPE,
} from "@retrospend/domain/accounts/version-columns";
import { CATEGORY_VERSION_COLUMNS } from "@retrospend/domain/category-version";
import { ENVELOPE_VERSION_COLUMNS } from "@retrospend/domain/envelope/envelope-version";
import { wallTime } from "@retrospend/domain/time-zone";
import { select, type Where } from "./filter";
import { known, type Model, modelOf, type Row } from "./model";
import { coerce, keyOf } from "./values";
import type { View } from "./view";

export interface Change {
	readonly model: string;
	readonly old: Row | null;
	readonly next: Row | null;
}

/**
 * The SQL functions ported here and in the `.device.ts` twins, helpers
 * included, each with the md5 of the body (`prosrc`) the port was read from.
 */
export const PORTED: Readonly<Record<string, string>> = {
	account_leg_moves_balance: "edc47e866cf3c457cd591dd23c5260a2",
	account_leg_apply: "63f531a68d1d2d16e10baae0171737d0",
	account_cap_counted: "44fd0395842a4ca0c1f7614c1ab13ce8",
	account_usd_per_unit: "86eb7e08f9c1df205905ce366abba94c",
	round_half_even: "7766849c237a6a59d2297b51e29cb877",
	asset_account_version_moves: "b10c18de60d40f5b83e1f45847fc78b2",
	category_version_moves: "e6aa0c1e45079d59f488c3070283e275",
	envelope_version_moves: "59ef621d6294086e023b1a14356441b8",
	stamp_moves: "84e2a4c60b97e6b49ce43f229f874255",
	budget_book_keep_creator: "7086d9b3ee0459ec5005ef3de6857de4",
	budget_dirty_month: "45a3dd4e014c5a8c17f98523c7205d86",
	budget_dirty_add: "64f1b00590555e2ea3c8e2e394cc03bf",
	budget_dirty_user: "0ba5ccd102dee5474c3cfaa056f7ed4a",
	budget_party_user: "68a2e173be1bf84e91f7222668c7161f",
	budget_dirty_book_day: "84518d862b2141677b4d1604a2868096",
	budget_dirty_expense_rows: "2284229272bb96e9d4a3a6328eefef89",
	budget_dirty_expense_update: "e2a35ee675ce8c6298809a4571a02380",
	budget_dirty_category_kind: "ad1d0e3b8be52a644a0b13dea112d40b",
	budget_dirty_rate_rows: "fa7bf05b43d187b013306b817305d31e",
	budget_dirty_rate_back: "69983324a8f271bfae90ee458a621164",
	budget_dirty_wealth: "2b1bdd5f9265ee5fea66f959db8d2301",
	budget_dirty_split_tx: "8c4ea6a305838e70ca7aa5bb842dddb9",
	budget_dirty_shared_tx: "81acb94c32cbdf6a37b24367d85ef00f",
	budget_dirty_share: "12e490f9f6faecc188c14f7db20d3f32",
	budget_dirty_share_row: "6c672c684b1a53024ce1d989d9872d33",
	budget_dirty_settlement: "87fcec560e8034d99d7892fa72386cf4",
	budget_dirty_settlement_row: "5125d2caf5a8d5aa0c3e8a0f62194417",
	budget_dirty_payment: "13060d4f9cb4ccbdb6fc639cf0580ff2",
	budget_dirty_routing: "f8d167d89b0b2393105595b2e0acfc6b",
	category_holder_count: "47329a99248fd6b4c7c3254bf05dd33f",
};

const STAMPS =
	"Tells other devices which row changed (sync_change). A protected account's rows travel as sealed records";
const GUARD =
	"Keeps one person from changing another's rows. A device holds one person, and shared rows are written on the server";
const PAYMENT =
	"Checks a payment while it is written. Payments are written on the server";

export const NOT_PORTED: Readonly<Record<string, string>> = {
	protection_guard_row:
		"Refuses a plain row on the server while protection is on. These tables are the protected copy",
	sync_stamp_rows: STAMPS,
	sync_stamp_book_rows: STAMPS,
	sync_stamp_book_self: STAMPS,
	sync_stamp_book_members: STAMPS,
	payment_group_trigger: PAYMENT,
	payment_guard_update: PAYMENT,
	payment_note_back: PAYMENT,
	payment_note_header: PAYMENT,
	release_payment_locks: PAYMENT,
	settlement_group_trigger: PAYMENT,
	settlement_guard_insert: PAYMENT,
	settlement_guard_update: PAYMENT,
	settlement_mark_insert: PAYMENT,
	settlement_note_claim: PAYMENT,
	project_participant_guard_update: GUARD,
	shared_transaction_guard_update: GUARD,
	split_participant_guard_update: GUARD,
	split_participant_record_removal: GUARD,
	split_participant_use_removal: GUARD,
	keystore_drop_user_keys:
		"Drops the server's keys of a deleted account. A device has none and deletes no account",
};

const moved = (columns: readonly string[], a: Row, b: Row) =>
	columns.some((c) => keyOf(a[c] ?? null) !== keyOf(b[c] ?? null));

/** The tables with a `<table>_stamp_moves` trigger. */
export const STAMPED: ReadonlySet<string> = new Set([
	"User",
	"Expense",
	"RecurringTemplate",
	"Budget",
	"BudgetBook",
	"EnvelopeGroup",
	"Envelope",
	"BudgetDraft",
	"IncomeRule",
	"IncomeRuleRun",
	"PayoffPlan",
	"NeedsYouSnooze",
	"ShadowProfile",
	"SharedTransaction",
	"SplitParticipant",
	"Payment",
	"FixRequest",
	"Project",
	"PaymentMethod",
]);

/** `stamp_moves`: an updatedAt always moves, so two writes in one millisecond differ. */
function stampMoves(m: Model, old: Row, next: Row): Row {
	const [was, is] = [old.updatedAt as Date, next.updatedAt as Date];
	return STAMPED.has(m.name) && is <= was
		? { ...next, updatedAt: new Date(was.getTime() + 1) }
		: next;
}

/** `category_version_moves` and `envelope_version_moves`. */
function versionMoves(
	m: Model,
	columns: readonly string[],
	old: Row,
	next: Row,
): Row {
	const [was, is] = [old.version as number, next.version as number];
	if (is < was)
		throw known("P2004", `A ${m.name} version cannot go down`, {
			modelName: m.name,
		});
	return is === was && moved(columns, old, next)
		? { ...next, version: was + 1 }
		: next;
}

/** `asset_account_version_moves`: the version is the database's own, whatever the write says. */
function accountVersionMoves(old: Row, next: Row): Row {
	const { exchangeRate: only } = ACCOUNT_VERSION_WHEN_RATE_TYPE;
	return moved(ACCOUNT_VERSION_COLUMNS, old, next) ||
		(next.exchangeRateType === only && moved(["exchangeRate"], old, next))
		? { ...next, version: (old.version as number) + 1 }
		: next;
}

/**
 * The BEFORE UPDATE triggers: the row as they leave it. `stamp_moves` fires
 * only for a statement that sets `updatedAt`, as every Prisma update does and
 * no foreign key action or trigger's own UPDATE.
 */
export function beforeUpdate(
	m: Model,
	old: Row,
	row: Row,
	statement: "stamped" | "unstamped",
): Row {
	const next = statement === "stamped" ? stampMoves(m, old, row) : row;
	switch (m.name) {
		case "AssetAccount":
			return accountVersionMoves(old, next);
		case "Category":
			return versionMoves(m, CATEGORY_VERSION_COLUMNS, old, next);
		case "Envelope":
			return versionMoves(m, ENVELOPE_VERSION_COLUMNS, old, next);
		case "BudgetBook":
			// budget_book_keep_creator.
			if (next.createdById !== old.createdById)
				throw known("P2004", "A budget book keeps its creator", {
					modelName: m.name,
				});
			return next;
		default:
			return next;
	}
}

const rowsOf = (view: View, model: string, where: Where) =>
	select(view.state, modelOf(model), where);

/** `account_leg_moves_balance`, through the domain's port of it. */
function accountLegMovesBalance(view: View, change: Change): void {
	const ids = [change.old?.accountId, change.next?.accountId].filter(
		(id): id is string => typeof id === "string",
	);
	const accounts = rowsOf(view, "AssetAccount", { id: { in: ids } });
	// The account goes with its legs (a cascade): nothing to move.
	if (!accounts.length) return;
	const snapshots = rowsOf(view, "AssetSnapshot", { accountId: { in: ids } });
	const [old, next] = [change.old, change.next] as unknown as (Leg | null)[];
	const leg: LegChange =
		old && next
			? { op: "update", old, next }
			: next
				? { op: "insert", leg: next }
				: { op: "delete", leg: old as Leg };
	const after = applyLegs(
		{
			accounts: new Map(
				accounts.map((a) => [a.id as string, a as unknown as LegAccount]),
			),
			snapshots: snapshots as unknown as LegSnapshot[],
		},
		[leg],
	);
	for (const a of accounts) {
		const n = after.accounts.get(a.id as string) as LegAccount;
		put(view, "AssetAccount", a, {
			balance: n.balance,
			countedUnits: n.countedUnits,
		});
	}
	after.snapshots.forEach((n, i) => {
		put(view, "AssetSnapshot", snapshots[i] as Row, {
			balance: n.balance,
			balanceInUSD: n.balanceInUSD,
		});
	});
}

/** An UPDATE a trigger or a SQL function makes: only the columns it names, `updatedAt` stays. */
export function put(view: View, model: string, old: Row, columns: Row): void {
	const m = modelOf(model);
	const stored = Object.fromEntries(
		Object.entries(columns).map(([k, v]) => [
			k,
			coerce(m, k, m.fields[k] as Model["fields"][string], v, true),
		]),
	);
	if (moved(Object.keys(stored), old, stored))
		view.replace(
			m,
			old,
			beforeUpdate(m, old, { ...old, ...stored }, "unstamped"),
		);
}

/** `budget_dirty_month`: never later than the row's real budget month. */
function dirtyMonth(at: Date, zone: string, latestStartDay: number): number {
	const { year, month, day } = wallTime(at, zone);
	let d = new Date(Date.UTC(year, month, day - 1));
	if (d.getUTCDate() < latestStartDay)
		d = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 0));
	return d.getUTCFullYear() * 100 + d.getUTCMonth() + 1;
}

const latestStartDay = (view: View, bookId: unknown) =>
	Math.max(
		1,
		...rowsOf(view, "BookPeriod", { bookId }).map((p) => p.startDay as number),
	);

/** The most marks a book keeps before they become one from the earliest month. */
const MOST_MARKS = 20;

/** `budget_dirty_add`. */
function dirtyAdd(view: View, bookId: unknown, from: number): void {
	if (!view.table("BudgetBook").rows.has(String(bookId))) return;
	const m = modelOf("BudgetDirty");
	const marks = select(view.state, m, { bookId });
	const createdAt = view.startedAt;
	if (
		marks.some(
			(x) =>
				(x.fromMonth as number) <= from &&
				keyOf(x.createdAt) === keyOf(createdAt),
		)
	)
		return;
	const full = marks.length >= MOST_MARKS;
	if (full) view.remove(m, marks);
	const fromMonth = full
		? Math.min(from, ...marks.map((x) => x.fromMonth as number))
		: from;
	view.insert(m, { bookId, fromMonth, createdAt });
}

/** `budget_dirty_user`: a person's own book from the month of `at`, or from its start. */
function dirtyUser(view: View, userId: unknown, at: Date | null): void {
	if (!userId) return;
	const where = { createdById: userId, isPersonal: true };
	for (const b of rowsOf(view, "BudgetBook", where))
		dirtyAdd(
			view,
			b.id,
			at ? dirtyMonth(at, b.timeZone as string, latestStartDay(view, b.id)) : 0,
		);
}

/** `budget_dirty_user(budget_party_user(type, id), at)`. */
function dirtyParty(view: View, type: unknown, id: unknown, at: Date | null) {
	if (type === "user") dirtyUser(view, id, at);
	if (type === "shadow")
		dirtyUser(
			view,
			view.table("ShadowProfile").rows.get(String(id))?.claimedById,
			at,
		);
}

const earliest = (...dates: (unknown | null | undefined)[]) =>
	new Date(
		Math.min(
			...dates
				.filter((d): d is Date => d instanceof Date)
				.map((d) => d.getTime()),
		),
	);

/** The old and new sides of a change that are there. */
const sides = (c: Change) =>
	[c.old, c.next].filter((r): r is Row => r !== null);

type After = (view: View, changes: readonly Change[]) => void;

const eachSide =
	(run: (view: View, row: Row) => void): After =>
	(view, changes) => {
		for (const c of changes) for (const row of sides(c)) run(view, row);
	};

/** One mark a person and a statement, from the earliest row it touched. */
const expenseMarks: After = (view, changes) => {
	const from = new Map<unknown, Date>();
	for (const c of changes)
		for (const r of sides(c)) {
			const held = from.get(r.userId);
			from.set(r.userId, held ? earliest(held, r.date) : (r.date as Date));
		}
	for (const [userId, at] of from) dirtyUser(view, userId, at);
};

const rateMarks: After = (view, changes) => {
	for (const { old, next } of changes) {
		// Only a rate for an earlier day can value a row that had none.
		if (!next || (old && (next.date as Date) >= (old.date as Date))) continue;
		for (const b of rowsOf(view, "BudgetBook", { currency: next.currency }))
			dirtyAdd(
				view,
				b.id,
				dirtyMonth(next.date as Date, "UTC", latestStartDay(view, b.id)),
			);
	}
};

const sharedMarks: After = (view, changes) => {
	for (const c of changes.filter((x) => x.model === "SharedTransaction")) {
		// A new expense is marked by its shares.
		if (!c.old) continue;
		const at = earliest(c.old.date, c.next?.date);
		const gone = changes
			.filter((x) => x.model === "SplitParticipant" && !x.next)
			.map((x) => x.old as Row)
			.filter((p) => p.transactionId === c.old?.id);
		const held = rowsOf(view, "SplitParticipant", { transactionId: c.old.id });
		for (const p of [...held, ...gone])
			dirtyParty(view, p.participantType, p.participantId, at);
		for (const r of sides(c)) dirtyParty(view, r.paidByType, r.paidById, at);
	}
};

const shareMarks = eachSide((view, share) => {
	const t = view
		.table("SharedTransaction")
		.rows.get(share.transactionId as string);
	// Deleted with its expense, which marked it.
	if (!t) return;
	const at = t.date as Date;
	dirtyParty(view, share.participantType, share.participantId, at);
	dirtyParty(view, t.paidByType, t.paidById, at);
});

const settlementMarks = eachSide((view, s) => {
	const payment = view.table("Payment").rows.get(String(s.paymentGroupId));
	const at = earliest(s.initiatedAt, s.settledAt, payment?.paidOn);
	dirtyParty(view, s.fromParticipantType, s.fromParticipantId, at);
	dirtyParty(view, s.toParticipantType, s.toParticipantId, at);
});

const paymentMarks: After = (view, changes) => {
	for (const c of changes) {
		if (!c.old) continue;
		const at = earliest(c.old.paidOn, c.next?.paidOn);
		for (const r of sides(c)) {
			dirtyParty(view, r.payerType, r.payerId, at);
			dirtyParty(view, r.payeeType, r.payeeId, at);
		}
	}
};

const routingMarks: After = (view, changes) => {
	for (const c of changes) {
		const routes = ["budgetRouting", "budgetEnvelopeId"];
		if (c.old && c.next && !moved(routes, c.old, c.next)) continue;
		for (const r of sides(c))
			dirtyParty(view, r.participantType, r.participantId, null);
	}
};

const kindMarks: After = (view, changes) => {
	for (const { old, next } of changes)
		if (old && next && old.kind !== next.kind)
			dirtyUser(view, next.userId, null);
};

const wealthMarks = eachSide((view, r) =>
	dirtyAdd(
		view,
		r.bookId,
		dirtyMonth(r.date as Date, "UTC", latestStartDay(view, r.bookId)),
	),
);

/** The AFTER triggers by table. `sharedMarks` also reads the shares that went with an expense. */
const AFTER: Readonly<Record<string, After>> = {
	AccountLeg: (view, changes) => {
		for (const c of changes) accountLegMovesBalance(view, c);
	},
	Expense: expenseMarks,
	Category: kindMarks,
	ExchangeRate: rateMarks,
	WealthTransfer: wealthMarks,
	SplitParticipant: shareMarks,
	Settlement: settlementMarks,
	Payment: paymentMarks,
	ProjectParticipant: routingMarks,
};

export function afterStatement(view: View, changes: readonly Change[]): void {
	for (const [model, run] of Object.entries(AFTER)) {
		const own = changes.filter((c) => c.model === model);
		if (own.length) run(view, own);
	}
	if (changes.some((c) => c.model === "SharedTransaction"))
		sharedMarks(view, changes);
}
