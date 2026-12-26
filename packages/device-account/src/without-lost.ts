// The rows of an account that lost some, made to hold together again: a row
// comes back only with the rows it names (the server's own-rows.ts). What the
// database does when a row is deleted is the rule for a reference to a lost
// one; only what differs is written here. No amount and no balance is changed:
// an account's balance is the last word on what the person had.
import {
	type RecordModel,
	recordSpec,
	SEALED_COLUMNS,
} from "@retrospend/api-contract/protection-inventory";
import type {
	WireRecord,
	WireRow,
} from "@retrospend/api-contract/protection-rows";
import { onDeleteOf } from "@retrospend/device-db/on-delete";

/**
 * What becomes of a row whose parent is lost: it goes along, it stays with the
 * reference cleared and these columns set, or the parent is made again (`missing`).
 */
type Rule = "goes" | "again" | WireRow;

/** By `Model.column`: where the database's own rule is wrong here, or where it has none (NoAction). */
const WITHOUT_PARENT: Readonly<Record<string, Rule>> = {
	// A part of a spread cost becomes a plain expense, so its month still counts it.
	"Expense.parentId": { isAmortizedChild: false },
	// Cleared, every read of the budget would answer that there is none.
	"BudgetBook.defaultEnvelopeId": "again",
	"Envelope.leftoverSweepToId": { leftoverRule: "CARRY" },
	// No envelope is Not planned yet.
	"BudgetMovement.fromEnvelopeId": {},
	"BudgetMovement.toEnvelopeId": {},
	// An undo without its move would move money alone.
	"BudgetMovement.revertsId": "goes",
	"IncomeRule.envelopeId": "goes",
	"PayoffPlan.envelopeId": {},
	"WealthTransfer.envelopeId": {},
	// The budget's side stays, or an envelope would get back money that left it.
	"WealthTransfer.transferId": {},
	"WealthTransfer.sourceExpenseId": {},
	// These records are nothing but the link.
	"SharedTransaction.categoryId": "goes",
	"SplitParticipant.categoryId": "goes",
	"Settlement.forgiveEnvelopeId": "goes",
	"ProjectParticipant.budgetEnvelopeId": { budgetRouting: "CATEGORY" },
	"AccountPicture.accountId": "goes",
};

/** The person is always there, and a public rate is not among the rows. */
const NEVER_LOST: ReadonlySet<string> = new Set(["User", "ExchangeRate"]);

/** What becomes of a row whose `column` names a lost row. Throws for a reference nobody decided on. */
export function ruleOf(table: RecordModel, column: string): Rule {
	const own = WITHOUT_PARENT[`${table}.${column}`];
	if (own) return own;
	const onDelete = onDeleteOf(table, column);
	if (onDelete === "Cascade") return "goes";
	if (onDelete === "SetNull") return {};
	throw new Error(`No rule for ${table}.${column}`);
}

export interface CutContext {
	userId: string;
	/** The person's own rate type for a currency. */
	rateTypeOf(currency: string): string;
	/** The name of a default envelope that has to be made again. */
	defaultName: string;
}

export interface Cut {
	rows: WireRecord[];
	/** How many rows go because one they name is lost or no longer shows them. */
	along: number;
	/** The settings are lost, and made again empty. */
	losesSettings: boolean;
	/** The budget itself is lost, and everything in it with it. */
	losesBudget: boolean;
}

const byTable = (rows: readonly WireRecord[], table: RecordModel) =>
	rows.filter((r) => r.table === table).map((r) => r.row);

/** An envelope with nothing but its name, where the links of the lost one still lead. */
function defaultEnvelope(
	book: WireRow,
	name: string,
	others: readonly WireRow[],
): WireRow {
	const empty = Object.fromEntries(
		Object.keys(recordSpec("Envelope").columns).map((c) => [c, null]),
	);
	return {
		...empty,
		id: book.defaultEnvelopeId ?? null,
		bookId: book.id ?? null,
		name,
		kind: "NONE",
		sortOrder: Math.max(-1, ...others.map((e) => Number(e.sortOrder))) + 1,
		targetMode: "REFILL",
		targetCadence: "MONTH",
		leftoverRule: "CARRY",
		wealthDedicated: false,
		version: 0,
		createdAt: book.createdAt ?? null,
		updatedAt: book.createdAt ?? null,
	};
}

/**
 * The rows without which the server refuses the set or the budget does not
 * open. Ids and times come from the book, so the same loss makes the same rows.
 */
function missing(
	rows: readonly WireRecord[],
	{ userId, rateTypeOf, defaultName }: CutContext,
): WireRecord[] {
	const made: WireRecord[] = [];
	if (byTable(rows, "User").length === 0)
		made.push({
			table: "User",
			row: { id: userId, ...SEALED_COLUMNS.User.cleared },
		});
	for (const book of byTable(rows, "BudgetBook")) {
		const id = book.id ?? null;
		const createdAt = book.createdAt ?? null;
		const of = (table: RecordModel) =>
			byTable(rows, table).filter((r) => r.bookId === id);
		const envelopes = of("Envelope");
		if (
			book.defaultEnvelopeId !== null &&
			!envelopes.some((e) => e.id === book.defaultEnvelopeId)
		)
			made.push({
				table: "Envelope",
				row: defaultEnvelope(book, defaultName, envelopes),
			});
		if (of("BudgetMember").length === 0)
			made.push({
				table: "BudgetMember",
				row: { id, bookId: id, userId, role: "OWNER", createdAt },
			});
		const periods = of("BookPeriod").sort(
			(a, b) => Number(a.fromMonth) - Number(b.fromMonth),
		);
		const fromMonth = book.startMonth ?? null;
		if (Number(periods[0]?.fromMonth ?? Infinity) > Number(fromMonth))
			made.push({
				table: "BookPeriod",
				row: {
					id,
					bookId: id,
					fromMonth,
					startDay: book.monthStartDay ?? null,
					rateType: periods[0]?.rateType ?? rateTypeOf(String(book.currency)),
					createdAt,
				},
			});
	}
	return made;
}

/** A movement between two lost envelopes says nothing any more (`budget_movement_side_check`). */
const isEmptyMovement = ({ table, row }: WireRecord) =>
	table === "BudgetMovement" &&
	row.fromEnvelopeId === null &&
	row.toEnvelopeId === null;

const showsPicture = (account: WireRow) => account.iconKind === "IMAGE";

/**
 * The rows without a picture that no account shows, which the server refuses.
 * The phone keeps the picture of an account that was deleted, for its undo, and
 * an older copy of an account may show none.
 */
export function withoutUnshownPictures(
	rows: readonly WireRecord[],
): WireRecord[] {
	const showing = new Set(
		byTable(rows, "AssetAccount")
			.filter(showsPicture)
			.map((a) => a.id),
	);
	return rows.filter(
		({ table, row }) =>
			table !== "AccountPicture" || showing.has(row.accountId ?? null),
	);
}

/** An account that shows a picture needs the picture's own record. */
function withoutLostPictures(rows: readonly WireRecord[]): WireRecord[] {
	const pictures = new Set(
		byTable(rows, "AccountPicture").map((r) => r.accountId),
	);
	return rows.map((r) =>
		r.table === "AssetAccount" &&
		showsPicture(r.row) &&
		!pictures.has(r.row.id ?? null)
			? { ...r, row: { ...r.row, iconKind: null } }
			: r,
	);
}

export function cutLoose(held: readonly WireRecord[], ctx: CutContext): Cut {
	const made = missing(held, ctx);
	let along = 0;
	let losesBudget = false;
	const has = new Map<string, Set<unknown>>();
	const shown = withoutUnshownPictures(held);
	along += held.length - shown.length;
	let rows = [...shown, ...made];
	for (const { table, row } of rows)
		has.set(table, (has.get(table) ?? new Set()).add(row.id));

	/** The row without what is lost, or null when it goes along. */
	function cut(record: WireRecord): WireRecord | null {
		const { table } = record;
		let { row } = record;
		for (const [column, target] of Object.entries(recordSpec(table).refs)) {
			const named = row[column];
			if (named === null || NEVER_LOST.has(target)) continue;
			if (has.get(target)?.has(named)) continue;
			const rule = ruleOf(table, column);
			if (target === "BudgetBook") losesBudget = true;
			if (rule === "goes") return null;
			if (rule === "again") throw new Error(`No ${target} for ${table}`);
			row = { ...row, ...rule, [column]: null };
		}
		const kept = row === record.row ? record : { table, row };
		return isEmptyMovement(kept) ? null : kept;
	}

	for (let before = -1; before !== rows.length; ) {
		before = rows.length;
		rows = rows.flatMap((record) => {
			const kept = cut(record);
			if (kept) return [kept];
			along++;
			has.get(record.table)?.delete(record.row.id);
			return [];
		});
	}
	return {
		rows: withoutLostPictures(rows),
		along,
		losesSettings: made.some((r) => r.table === "User"),
		losesBudget,
	};
}
