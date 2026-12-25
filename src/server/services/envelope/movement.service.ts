/**
 * Movements (D28, build plan 02 §2): assign, set, move, cover, take back and
 * undo, written to the append-only ledger. Every write:
 *
 * - takes the book's advisory lock first, so two writes never both pass a
 *   cap read before either commits (concurrent assign, S15);
 * - is idempotent on client ids: a retry with the same id returns what the
 *   first call wrote, and a reused id with other content is refused;
 * - only touches the current or the next month (D22);
 * - caps moves out of an envelope at max(0, Left); SET never blocks this
 *   month and may leave an envelope negative (B5). Next month, nothing goes
 *   back to To assign beyond what was assigned there (the caps are owned by
 *   @retrospend/domain/envelope/movement: Tracker and takeBackCap);
 * - returns every envelope it moved with its Left before and after, and To
 *   assign before and after (RC-5).
 *
 * Runs on the caller's transaction, so the `*.mutation.ts` wrappers preview it.
 */
import { randomUUID } from "node:crypto";
import { EnvelopeError } from "@retrospend/domain/envelope/errors";
import {
	assignRows,
	checkEnvelope,
	checkMonth,
	matchesAssign,
	moveRow,
	sameRow,
	Tracker,
} from "@retrospend/domain/envelope/movement";
import type { Minor, MonthKey } from "@retrospend/domain/envelope/types";
import { fromMinor, toMinor } from "@retrospend/domain/envelope/units";
import type {
	AssignInput,
	CoverInput,
	Money,
	MoveInput,
	MovementResult,
	UndoInput,
} from "~/lib/schemas/envelope";
import type { Prisma, MovementKind as StoredKind } from "~prisma";
import { checkCarry } from "./carry-cap";
import { forgetMonthViews } from "./month-read";
import {
	lockedSnapshot,
	type NewMovement,
	type Snapshot,
	snapshot,
} from "./movement-state";
import { markRulesSkipped, standingRuleRows } from "./rule.service";

type Tx = Prisma.TransactionClient;

const money = (s: Snapshot, minor: Minor): Money => ({
	minor,
	currency: s.loaded.book.currency,
});

/** A client id that already names another row reads as a reused id, not a crash. */
async function createRows(tx: Tx, args: Prisma.BudgetMovementCreateManyArgs) {
	try {
		await tx.budgetMovement.createMany(args);
	} catch (error) {
		if ((error as { code?: string }).code === "P2002")
			throw new EnvelopeError(
				"ID_REUSED",
				"that id was already used for another change",
			);
		throw error;
	}
	forgetMonthViews(tx);
}

export async function insert(
	tx: Tx,
	s: Snapshot,
	userId: string,
	rows: NewMovement[],
) {
	if (rows.length === 0) return;
	await createRows(tx, {
		data: rows.map((r) => ({
			id: r.id,
			bookId: s.loaded.row.id,
			month: r.month,
			fromEnvelopeId: r.from,
			toEnvelopeId: r.to,
			amount: fromMinor(r.minor, s.loaded.book.currency).toString(),
			kind: r.kind,
			batchId: r.batchId,
			revertsId: r.revertsId ?? null,
			actorUserId: userId,
		})),
	});
}

type StoredMovement = Awaited<
	ReturnType<Tx["budgetMovement"]["findMany"]>
>[number];

function toResultRows(
	rows: StoredMovement[],
	currency: string,
): MovementResult["movements"] {
	return rows.map((r) => ({
		id: r.id,
		month: r.month,
		from: r.fromEnvelopeId,
		to: r.toEnvelopeId,
		amount: { minor: toMinor(r.amount.toString(), currency), currency },
		kind: r.kind,
		batchId: r.batchId,
		revertsId: r.revertsId,
		createdAt: r.createdAt,
	}));
}

/** Reads back what was written and how it moved each envelope and To assign. */
export async function result(
	tx: Tx,
	userId: string,
	now: Date,
	before: Snapshot,
	ids: string[],
): Promise<MovementResult> {
	const stored = await tx.budgetMovement.findMany({
		where: { id: { in: ids } },
		orderBy: { id: "asc" },
	});
	const after = await snapshot(tx, userId, now);
	const touched = new Map<string, MonthKey>();
	for (const r of stored) {
		if (r.fromEnvelopeId) touched.set(r.fromEnvelopeId, r.month);
		if (r.toEnvelopeId) touched.set(r.toEnvelopeId, r.month);
	}
	return {
		movements: toResultRows(stored, before.loaded.book.currency),
		envelopes: [...touched].map(([id, month]) => ({
			id,
			before: money(before, before.left(id, month)),
			after: money(after, after.left(id, month)),
		})),
		toAssign: {
			before: money(before, before.toAssign),
			after: money(after, after.toAssign),
		},
	};
}

/** A retry of a write already made: the same ids with the same content, or a refusal. */
export async function replay(
	tx: Tx,
	userId: string,
	now: Date,
	s: Snapshot,
	where: Prisma.BudgetMovementWhereInput,
	matches: (rows: StoredMovement[]) => boolean,
) {
	const existing = await tx.budgetMovement.findMany({
		where: { ...where, bookId: s.loaded.row.id },
	});
	if (existing.length === 0) return null;
	if (!matches(existing))
		throw new EnvelopeError(
			"ID_REUSED",
			"that id was already used for another change",
		);
	return result(
		tx,
		userId,
		now,
		s,
		existing.map((x) => x.id),
	);
}

export async function assign(
	tx: Tx,
	userId: string,
	input: AssignInput,
	now: Date,
): Promise<MovementResult> {
	const s = await lockedSnapshot(tx, userId, now);
	const again = await replay(
		tx,
		userId,
		now,
		s,
		{ batchId: input.batchId },
		matchesAssign(input, s.loaded.book.currency),
	);
	if (again) return again;
	checkMonth(input.month, s);
	const rows = assignRows(input, s);
	await insert(tx, s, userId, rows);
	return result(
		tx,
		userId,
		now,
		s,
		rows.map((r) => r.id),
	);
}

export interface PlanItem {
	id: string;
	envelopeId: string;
	month: MonthKey;
	/** Positive: a plan only adds. */
	amountMinor: Minor;
}

/**
 * One plan as one batch across the current and the next month (Use my plan
 * with "Next month", D22), so a single undo takes all of it back. Adds only:
 * nothing is capped.
 */
export async function assignPlan(
	tx: Tx,
	userId: string,
	input: { batchId: string; items: readonly PlanItem[] },
	now: Date,
): Promise<MovementResult> {
	const s = await lockedSnapshot(tx, userId, now);
	const currency = s.loaded.book.currency;
	const rows: NewMovement[] = input.items.map((i) => ({
		id: i.id,
		month: i.month,
		from: null,
		to: i.envelopeId,
		minor: i.amountMinor,
		kind: "ASSIGN",
		batchId: input.batchId,
	}));
	const again = await replay(
		tx,
		userId,
		now,
		s,
		{ batchId: input.batchId },
		(stored) =>
			stored.length === rows.length &&
			stored.every((x) => rows.some((r) => sameRow(x, r, currency))),
	);
	if (again) return again;
	for (const r of rows) {
		if (r.minor <= 0) throw new EnvelopeError("INVALID", "a plan only adds");
		checkMonth(r.month, s);
		checkEnvelope(r.to as string, s);
	}
	await insert(tx, s, userId, rows);
	return result(
		tx,
		userId,
		now,
		s,
		rows.map((r) => r.id),
	);
}

type Leaving = Pick<NewMovement, "from" | "to" | "month" | "minor">;

/** A later month never hands carried money back to To assign; this month a row that mirrors or sets may go below zero (B5). */
function checkHandedBack(t: Tracker, r: Leaving, s: Snapshot) {
	if (r.to === null && r.month > s.current) t.check(r);
}

/** A stored movement, as a phone that keeps it after a restore asks about it. */
export type KeptMovement = Leaving & {
	kind: StoredKind;
	batchId: string | null;
};

/** The month has funding already, so what the phone lost of it was made again. */
class FundedAlready extends EnvelopeError {
	constructor() {
		super("INVALID", "that month has its funding");
	}
}

/** What is asked of a kept movement, over the book as it is now. */
interface Asked {
	tx: Tx;
	s: Snapshot;
	t: Tracker;
	row: KeptMovement;
}
const tooMuch = (message: string) => new EnvelopeError("INVALID", message);

/** The caps that hold a movement to what its source has now. */
const HELD = {
	/** No more than the envelope it leaves holds. The normal case: a kind that only adds never asks. */
	held: ({ t, row }: Asked) => t.check(row),
	/** What `move` itself checks. */
	move({ s, row: { kind, minor, ...ends } }: Asked) {
		const input = { ...ends, id: "", amountMinor: minor };
		moveRow({ ...input, kind: kind as MoveInput["kind"] }, s);
	},
	/**
	 * `applyWhatIf`: real money only, out of To assign too. The moves of one What
	 * if share their time, so their order is gone: a step that lives on what an
	 * earlier one brought may be refused.
	 */
	whatIf({ s, t, row }: Asked) {
		t.check(row);
		if (!row.from && row.minor > Math.max(0, s.toAssign))
			throw tooMuch("that is more than Not planned yet holds");
	},
	/** `fixNegative`: also no more than To assign is short. */
	shortage({ s, t, row }: Asked) {
		t.check(row);
		if (row.minor > Math.max(0, -s.toAssign))
			throw tooMuch("To assign is not that short");
	},
	/** `resetEnvelopes`: takes what is left, and gives what is missing. */
	reset({ s, t, row }: Asked) {
		t.check(row);
		if (row.to && row.minor > Math.max(0, -s.left(row.to, row.month)))
			throw tooMuch("nothing is missing there");
	},
};

/** The caps of a kind whose own write may take an envelope below zero. */
const BELOW = {
	/** `move`, except for the rows with a batch: `createEnvelope` and `updateEnvelope` write those, and no other write does. */
	moveOrEdit(asked: Asked) {
		if (!asked.row.batchId) HELD.move(asked);
	},
	/** Only what a later month hands back. */
	handedBack: ({ s, t, row }: Asked) => checkHandedBack(t, row, s),
	/** What `carryOverspend` checks. */
	async overspent({ tx, s, row }: Asked) {
		if (row.from)
			await checkCarry(tx, s, { envelopeId: row.from, amountMinor: row.minor });
	},
	/** With a batch it is a month's own funding, which the app makes once. Rows of one batch do not refuse each other. */
	async funding({ tx, s, row }: Asked) {
		if (!row.batchId) return;
		const funding = await tx.budgetMovement.findMany({
			where: { bookId: s.loaded.row.id, month: row.month, kind: "PLAN_FUND" },
			select: { batchId: true },
		});
		if (funding.some((f) => f.batchId && f.batchId !== row.batchId))
			throw new FundedAlready();
	},
};

/**
 * What each kind of movement is held to when it is kept. It takes no more than
 * its source holds now; a kind goes below that only where its own write does,
 * and says why. What cannot be told is refused: a refused choice stays listed
 * and loses nothing, while one that goes in wrongly changes the budget.
 */
const KEPT: Record<
	StoredKind,
	{ cap: keyof typeof HELD } | { cap: keyof typeof BELOW; why: string }
> = {
	ASSIGN: { cap: "held" },
	RULE: { cap: "held" },
	ARCHIVE: { cap: "held" },
	// Nothing writes these two.
	AUTO_FILL: { cap: "held" },
	MIGRATION: { cap: "held" },
	COVER: { cap: "move" },
	UNASSIGN: { cap: "move" },
	PLAN_APPLY: { cap: "whatIf" },
	FIX_NEGATIVE: { cap: "shortage" },
	RESET: { cap: "reset" },
	MOVE: {
		cap: "moveOrEdit",
		why: "An envelope edit moves the money of spending that moved with its category, spent or not (neutralRows). It comes in one choice with the edit",
	},
	SET: { cap: "handedBack", why: "An amount may be set below what is spent" },
	UNDO: {
		cap: "handedBack",
		why: "It takes back what was given, spent or not",
	},
	CARRY_OVERSPEND: {
		cap: "overspent",
		why: "It charges this month for last month's overspend, and may overspend it too",
	},
	PLAN_FUND: {
		cap: "funding",
		why: "A limit may go below what is spent; a month's own funding only adds",
	},
};
export const isStoredKind = (kind: string): kind is StoredKind =>
	Object.hasOwn(KEPT, kind);

/** Whether the app makes the refused row again by itself, so nothing the person did is lost without it. */
export const isMadeAgain = (kind: StoredKind, refusal: unknown): boolean =>
	kind === "RULE" || refusal instanceof FundedAlready;

/**
 * Whether a movement could go in now, by the checks of the write that makes
 * its kind (KEPT); it throws the refusal and writes nothing. For a protected
 * account's phone, which keeps movements a restored server lost
 * (packages/device-server/src/check-move.ts). Every kind is refused in a closed
 * month and for an envelope that is gone, and every kind but UNDO for one that
 * is archived: `undo` does not ask that either.
 */
export async function checkMove(
	tx: Tx,
	userId: string,
	row: KeptMovement,
	now: Date,
): Promise<void> {
	const s = await lockedSnapshot(tx, userId, now);
	checkMonth(row.month, s);
	const envelopes = s.envelopes.map((e) => ({
		...e,
		archived: e.archived && row.kind !== "UNDO",
	}));
	for (const id of [row.from, row.to])
		if (id) checkEnvelope(id, { ...s, envelopes });
	const caps = { ...HELD, ...BELOW };
	await caps[KEPT[row.kind].cap]({ tx, s, t: new Tracker(s), row });
}

export async function move(
	tx: Tx,
	userId: string,
	input: MoveInput,
	now: Date,
): Promise<MovementResult> {
	const s = await lockedSnapshot(tx, userId, now);
	const row: NewMovement = {
		id: input.id,
		month: input.month,
		from: input.from,
		to: input.to,
		minor: input.amountMinor,
		kind: input.kind,
		batchId: null,
	};
	const currency = s.loaded.book.currency;
	const again = await replay(tx, userId, now, s, { id: input.id }, (rows) =>
		rows.every((x) => sameRow(x, row, currency)),
	);
	if (again) return again;
	checkMonth(input.month, s);
	const built = moveRow(input, s);
	await insert(tx, s, userId, [built]);
	return result(tx, userId, now, s, [built.id]);
}

/** Cover an overspent envelope (SPEC §6.5): a COVER move into it from To assign or another envelope. */
export function cover(
	tx: Tx,
	userId: string,
	input: CoverInput,
	now: Date,
): Promise<MovementResult> {
	return move(
		tx,
		userId,
		{
			id: input.id,
			month: input.month,
			from: input.from,
			to: input.envelopeId,
			amountMinor: input.amountMinor,
			kind: "COVER",
		},
		now,
	);
}

/** Appends mirror rows for one movement or a whole batch; a batch undoes as one (D28). */
export async function undo(
	tx: Tx,
	userId: string,
	input: UndoInput,
	now: Date,
): Promise<MovementResult> {
	const s = await lockedSnapshot(tx, userId, now);
	const where =
		"movementId" in input.target
			? { id: input.target.movementId }
			: { batchId: input.target.batchId };
	const originals = await tx.budgetMovement.findMany({
		where: { ...where, bookId: s.loaded.row.id },
	});
	const ids = new Set(originals.map((o) => o.id));
	const again = await replay(
		tx,
		userId,
		now,
		s,
		{ batchId: input.id },
		// A rule batch's undo also reverts the money in's other rule batches.
		(rows) =>
			rows.some((x) => x.revertsId !== null && ids.has(x.revertsId)) &&
			rows.every((x) => x.kind === "UNDO" && x.revertsId !== null),
	);
	if (again) return again;
	if (originals.length === 0)
		throw new EnvelopeError("NOT_FOUND", "nothing to undo");
	if (originals.some((o) => o.kind === "UNDO"))
		throw new EnvelopeError("INVALID", "an undo cannot be undone");
	// An envelope edit also moved categories, rules or targets: only its own undo puts all of that back.
	const edits = await tx.envelopeChange.count({
		where: {
			bookId: s.loaded.row.id,
			id: {
				in: originals.flatMap((o) => (o.batchId ? [o.batchId] : [])),
			},
		},
	});
	if (edits > 0)
		throw new EnvelopeError(
			"INVALID",
			"this belongs to an envelope edit: undo the edit instead (envelope.undoChange)",
		);
	const undone = await tx.budgetMovement.count({
		where: { revertsId: { in: originals.map((o) => o.id) } },
	});
	if (undone > 0)
		throw new EnvelopeError("ALREADY_UNDONE", "that change was already undone");
	for (const o of originals) checkMonth(o.month, s);
	const rows: NewMovement[] = originals.map((o) => ({
		id: randomUUID(),
		month: o.month,
		from: o.toEnvelopeId,
		to: o.fromEnvelopeId,
		minor: toMinor(o.amount.toString(), s.loaded.book.currency),
		kind: "UNDO",
		batchId: input.id,
		revertsId: o.id,
	}));
	// Undoing a rule batch takes back the money in's other rule batches too,
	// so no rule money is left once the row is skipped (SPEC §5.10). A batch
	// from a closed month is taken back in the current month (D22).
	const ruled = originals.flatMap((o) =>
		o.kind === "RULE" && o.sourceExpenseId ? [o.sourceExpenseId] : [],
	);
	for (const o of await standingRuleRows(tx, s.loaded.row.id, ruled, ids))
		rows.push({
			id: randomUUID(),
			month: Math.max(o.month, s.current),
			from: o.toEnvelopeId,
			to: o.fromEnvelopeId,
			minor: toMinor(o.amount.toString(), s.loaded.book.currency),
			kind: "UNDO",
			batchId: input.id,
			revertsId: o.id,
		});
	// An exact mirror, but next month it may not hand carried money back to To assign.
	const t = new Tracker(s);
	for (const r of rows) {
		checkHandedBack(t, r, s);
		t.apply(r);
	}
	await insert(tx, s, userId, rows);
	await markRulesSkipped(tx, s.loaded.row.id, ruled);
	return result(
		tx,
		userId,
		now,
		s,
		rows.map((r) => r.id),
	);
}
