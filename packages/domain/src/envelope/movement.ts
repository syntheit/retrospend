/**
 * The one owner of the movement rules (M7, slice-device-envelopes.md): which
 * months a movement may touch, which envelopes it may name, the caps on money
 * leaving an envelope, how an assign or a move turns into ledger rows, and
 * whether stored rows are a retry of a write already made. Pure: no database,
 * no clock. The server builds a `MovementSnapshot` from Postgres under the
 * book's lock (src/server/services/envelope/movement-state.ts) and the
 * device builds the same shape from its own book; both call these functions
 * and nothing else decides a movement.
 *
 * Refusal order, as the services apply it: replay (matchesAssign, sameRow),
 * then checkMonth, then checkEnvelope, then the cap (Tracker.check).
 *
 * Undo rules (no undo of an undo, ALREADY_UNDONE, envelope-edit and rule
 * batches, the next-month mirror cap) stay in the server's movement.service:
 * they read ledger rows and change records the device does not hold.
 */
import { addMonths } from "./calendar";
import { EnvelopeError } from "./errors";
import type { Minor, MonthKey } from "./types";
import { toMinor } from "./units";

export type MovementKind =
	| "ASSIGN"
	| "SET"
	| "MOVE"
	| "COVER"
	| "UNASSIGN"
	| "UNDO"
	| "PLAN_FUND"
	| "PLAN_APPLY"
	| "CARRY_OVERSPEND"
	| "FIX_NEGATIVE"
	| "RESET"
	| "ARCHIVE";

export interface NewMovement {
	id: string;
	month: MonthKey;
	/** null = To assign. */
	from: string | null;
	to: string | null;
	minor: Minor;
	kind: MovementKind;
	batchId: string | null;
	revertsId?: string;
}

/**
 * Everything the rules read, and nothing else. The readers answer for the
 * book as it stands after every committed and every queued write.
 */
export interface MovementSnapshot {
	/** The book's currency; stored amounts are compared in its minor units. */
	currency: string;
	/** The month the book is in (the book's zone and month start decide it). */
	current: MonthKey;
	envelopes: ReadonlyArray<{ id: string; archived: boolean }>;
	left: (envelopeId: string, month: MonthKey) => Minor;
	assigned: (envelopeId: string, month: MonthKey) => Minor;
	/** Net movements out of To assign in a month. */
	poolAssigned: (month: MonthKey) => Minor;
}

/** A ledger row as stored: the amount is a decimal in the book's currency. */
export interface StoredMovementRow {
	id: string;
	month: MonthKey;
	fromEnvelopeId: string | null;
	toEnvelopeId: string | null;
	kind: string;
	amount: { toString(): string };
}

export interface AssignRequest {
	batchId: string;
	month: MonthKey;
	/** add: change Assigned by the amount (negative takes back, capped). set: make Assigned this amount. */
	mode: "add" | "set";
	items: ReadonlyArray<{ id: string; envelopeId: string; amountMinor: Minor }>;
}

export interface MoveRequest {
	id: string;
	month: MonthKey;
	/** null = To assign. */
	from: string | null;
	to: string | null;
	amountMinor: Minor;
	kind: "MOVE" | "COVER" | "UNASSIGN";
}

/**
 * The most that can go from an envelope back to To assign. This month: what
 * the envelope holds. Next month: also no more than was assigned to it there,
 * and no more than To assign gave next month in total. Next month's Left
 * includes this month's projected carry, which To assign already counts, so
 * taking that back would show the same money twice.
 */
export function takeBackCap(p: {
	month: MonthKey;
	currentMonth: MonthKey;
	left: Minor;
	/** Assigned(e, month): net movements into the envelope that month. */
	assigned: Minor;
	/** Net movements out of To assign that month. */
	poolAssigned: Minor;
}): Minor {
	if (p.month <= p.currentMonth) return Math.max(0, p.left);
	return Math.max(0, Math.min(p.left, p.assigned, p.poolAssigned));
}

/** Only the current month and the next can be planned (D22). */
export function checkMonth(month: MonthKey, s: MovementSnapshot) {
	if (month < s.current)
		throw new EnvelopeError("MONTH_CLOSED", "that month has closed");
	if (month > addMonths(s.current, 1))
		throw new EnvelopeError(
			"INVALID",
			"money can be planned for this month and the next only",
		);
}

export function checkEnvelope(id: string, s: MovementSnapshot) {
	const e = s.envelopes.find((x) => x.id === id);
	if (!e) throw new EnvelopeError("NOT_FOUND", "no such envelope");
	if (e.archived)
		throw new EnvelopeError("INVALID", "that envelope is archived");
}

/**
 * Running Left and Assigned while a write builds its rows, so every row of a
 * batch is capped against the rows before it.
 */
export class Tracker {
	private readonly delta = new Map<string, { left: Minor; assigned: Minor }>();
	private readonly pool = new Map<MonthKey, Minor>();

	constructor(private readonly s: MovementSnapshot) {}

	private key = (id: string, month: MonthKey) => `${id}:${month}`;

	left(id: string, month: MonthKey) {
		return (
			this.s.left(id, month) + (this.delta.get(this.key(id, month))?.left ?? 0)
		);
	}

	assigned(id: string, month: MonthKey) {
		return (
			this.s.assigned(id, month) +
			(this.delta.get(this.key(id, month))?.assigned ?? 0)
		);
	}

	/** Most that can go from `id` back to To assign. */
	takeBackCap(id: string, month: MonthKey) {
		return takeBackCap({
			month,
			currentMonth: this.s.current,
			left: this.left(id, month),
			assigned: this.assigned(id, month),
			poolAssigned: this.s.poolAssigned(month) + (this.pool.get(month) ?? 0),
		});
	}

	apply(r: Pick<NewMovement, "from" | "to" | "month" | "minor">) {
		const bump = (id: string, v: Minor) => {
			const d = this.delta.get(this.key(id, r.month)) ?? {
				left: 0,
				assigned: 0,
			};
			this.delta.set(this.key(id, r.month), {
				left: d.left + v,
				assigned: d.assigned + v,
			});
		};
		if (r.from) bump(r.from, -r.minor);
		else this.pool.set(r.month, (this.pool.get(r.month) ?? 0) + r.minor);
		if (r.to) bump(r.to, r.minor);
		else this.pool.set(r.month, (this.pool.get(r.month) ?? 0) - r.minor);
	}

	/** Refuses a row that takes more than the cap out of its source. */
	check(r: Pick<NewMovement, "from" | "to" | "month" | "minor">) {
		if (!r.from) return;
		const cap =
			r.to === null
				? this.takeBackCap(r.from, r.month)
				: Math.max(0, this.left(r.from, r.month));
		if (r.minor > cap)
			throw new EnvelopeError(
				"OVER_CAP",
				"that is more than the envelope holds",
				cap,
			);
	}
}

/** The same row: id, month, both ends, kind and amount. */
export function sameRow(
	x: StoredMovementRow,
	e: NewMovement,
	currency: string,
) {
	return (
		x.id === e.id &&
		x.month === e.month &&
		x.fromEnvelopeId === e.from &&
		x.toEnvelopeId === e.to &&
		x.kind === e.kind &&
		toMinor(x.amount.toString(), currency) === e.minor
	);
}

/**
 * Rows a batch wrote match its items: same envelope, month and kind; for add,
 * the same signed amount. Checks stored rows against items, not the reverse,
 * so an item added to a batch on retry is silently not written (PR0 pins it).
 */
export function matchesAssign(input: AssignRequest, currency: string) {
	return (rows: ReadonlyArray<StoredMovementRow>) =>
		rows.every((x) => {
			const item = input.items.find((i) => i.id === x.id);
			if (!item || x.month !== input.month) return false;
			if (
				x.fromEnvelopeId !== item.envelopeId &&
				x.toEnvelopeId !== item.envelopeId
			)
				return false;
			if (input.mode === "set") return x.kind === "SET";
			const back = item.amountMinor < 0;
			return (
				x.kind === (back ? "UNASSIGN" : "ASSIGN") &&
				(back ? x.fromEnvelopeId : x.toEnvelopeId) === item.envelopeId &&
				toMinor(x.amount.toString(), currency) === Math.abs(item.amountMinor)
			);
		});
}

/** The rows one assign batch writes; a zero delta writes none. */
export function assignRows(
	input: AssignRequest,
	s: MovementSnapshot,
): NewMovement[] {
	const t = new Tracker(s);
	const next = input.month > s.current;
	const rows: NewMovement[] = [];
	for (const item of input.items) {
		checkEnvelope(item.envelopeId, s);
		const e = item.envelopeId;
		const delta =
			input.mode === "set"
				? item.amountMinor - t.assigned(e, input.month)
				: item.amountMinor;
		if (delta === 0) continue;
		const takesBack = delta < 0;
		const row: NewMovement = {
			id: item.id,
			month: input.month,
			from: takesBack ? e : null,
			to: takesBack ? null : e,
			minor: Math.abs(delta),
			kind: input.mode === "set" ? "SET" : takesBack ? "UNASSIGN" : "ASSIGN",
			batchId: input.batchId,
		};
		// SET never blocks this month (B5); next month it may not hand back carried money.
		if (takesBack && (input.mode === "add" || next)) t.check(row);
		t.apply(row);
		rows.push(row);
	}
	return rows;
}

/** The row one move, cover or take back writes, or the refusal. */
export function moveRow(input: MoveRequest, s: MovementSnapshot): NewMovement {
	if (input.from === input.to)
		throw new EnvelopeError("INVALID", "pick two different places");
	if (input.kind === "UNASSIGN" && (input.from === null || input.to !== null))
		throw new EnvelopeError(
			"INVALID",
			"take back moves money from an envelope to the pool",
		);
	if (input.kind === "COVER" && input.to === null)
		throw new EnvelopeError("INVALID", "cover moves money into an envelope");
	if (input.kind === "MOVE" && (input.from === null || input.to === null))
		throw new EnvelopeError("INVALID", "move runs between two envelopes");
	for (const id of [input.from, input.to]) if (id) checkEnvelope(id, s);
	const row: NewMovement = {
		id: input.id,
		month: input.month,
		from: input.from,
		to: input.to,
		minor: input.amountMinor,
		kind: input.kind,
		batchId: null,
	};
	new Tracker(s).check(row);
	return row;
}
