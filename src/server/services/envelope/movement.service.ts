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

/** The row a move writes, or the refusal. */
function allowedMove(input: MoveInput, s: Snapshot): NewMovement {
	checkMonth(input.month, s);
	return moveRow(input, s);
}

type Leaving = Pick<NewMovement, "from" | "to" | "month" | "minor">;

/** A later month never hands carried money back to To assign; this month a row that mirrors or sets may go below zero (B5). */
function checkHandedBack(t: Tracker, r: Leaving, s: Snapshot) {
	if (r.to === null && r.month > s.current) t.check(r);
}

/** A stored movement, as a phone that keeps it after a restore asks about it. */
export type KeptMovement = Leaving & { kind: StoredKind };

/**
 * What each kind of movement may take out of an envelope when it is kept, by
 * the check of the write that makes it:
 * - `move`: everything `move` checks, for MOVE, COVER and UNASSIGN.
 * - `held`: no more than the envelope holds. `fixNegative` never takes more.
 * - `handedBack`: what a SET checks: only a later month has a cap.
 * - `undo`: the same cap, and an archived envelope is no reason to refuse.
 * - `overspent`: what `carryOverspend` checks.
 * - `asItIs`: no cap. It only adds, or it is one step of something bigger that
 *   was made whole.
 * `madeAgain`: the app writes such a row by itself, so nothing the person did
 * is lost without it.
 */
const KEPT: Record<
	StoredKind,
	{
		cap: "move" | "held" | "handedBack" | "undo" | "overspent" | "asItIs";
		madeAgain: boolean;
	}
> = {
	MOVE: { cap: "move", madeAgain: false },
	COVER: { cap: "move", madeAgain: false },
	UNASSIGN: { cap: "move", madeAgain: false },
	FIX_NEGATIVE: { cap: "held", madeAgain: false },
	SET: { cap: "handedBack", madeAgain: false },
	UNDO: { cap: "undo", madeAgain: false },
	CARRY_OVERSPEND: { cap: "overspent", madeAgain: false },
	ASSIGN: { cap: "asItIs", madeAgain: false },
	PLAN_FUND: { cap: "asItIs", madeAgain: false },
	PLAN_APPLY: { cap: "asItIs", madeAgain: false },
	RESET: { cap: "asItIs", madeAgain: false },
	ARCHIVE: { cap: "asItIs", madeAgain: false },
	MIGRATION: { cap: "asItIs", madeAgain: false },
	// Nothing writes it.
	AUTO_FILL: { cap: "asItIs", madeAgain: false },
	RULE: { cap: "asItIs", madeAgain: true },
};
export const isStoredKind = (kind: string): kind is StoredKind =>
	Object.hasOwn(KEPT, kind);
export const isMadeAgain = (kind: StoredKind) => KEPT[kind].madeAgain;

/**
 * Whether a movement could go in now, by the checks of the write that makes
 * its kind; it throws the refusal and writes nothing. For a protected account's
 * phone, which keeps movements a restored server lost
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
	const { kind, month, from, to, minor } = row;
	const { cap } = KEPT[kind];
	if (cap === "move") {
		const input = { id: "", month, from, to, amountMinor: minor };
		allowedMove({ ...input, kind: kind as MoveInput["kind"] }, s);
		return;
	}
	checkMonth(month, s);
	const envelopes = s.envelopes.map((e) => ({
		...e,
		archived: e.archived && cap !== "undo",
	}));
	for (const id of [from, to]) if (id) checkEnvelope(id, { ...s, envelopes });
	const t = new Tracker(s);
	if (cap === "held") t.check(row);
	if (cap === "handedBack" || cap === "undo") checkHandedBack(t, row, s);
	if (cap === "overspent" && from)
		await checkCarry(tx, s, { envelopeId: from, amountMinor: minor });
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
	const built = allowedMove(input, s);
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
