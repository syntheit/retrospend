/**
 * What the device's budget movement writes share (movement-write-local.ts):
 * the body checks in the order the v1 route makes them, the refusals, the
 * rows, the replay of a retry and the answer.
 *
 * The rules are the domain's (envelope/movement: checkMonth, checkEnvelope,
 * the caps, assignRows, moveRow, sameRow, matchesAssign) and nothing here
 * decides a movement. This file adds only what a device cannot do or reads
 * differently: the book comes from the device's rows, a missing or unreadable
 * budget is "the server's", and the answer (RC-5: Left before and after of
 * each envelope moved, To assign before and after) is built from two loads of
 * the book, as the server builds it (movement.service.ts `result`).
 */
import { excessDecimals } from "@retrospend/domain/accounts/refusals";
import { EnvelopeError } from "@retrospend/domain/envelope/errors";
import type {
	MovementKind,
	NewMovement,
	StoredMovementRow,
} from "@retrospend/domain/envelope/movement";
import type { Minor, MonthKey } from "@retrospend/domain/envelope/types";
import { fromMinor, toMinor } from "@retrospend/domain/envelope/units";
import { IdTakenError } from "@retrospend/domain/id-taken";
import { BudgetUnreadable } from "./budget-book";
import type { SealedCloseSource } from "./close-sealed";
import type { SealedFrozenSource } from "./frozen-sealed";
import type { DeviceMovementState } from "./movement-snapshot";
import { InvalidInputError, type TableRows } from "./port";
import type { Repos } from "./repos";

/** The instant a movement is booked at and whose book it is. */
export interface MovementMoment {
	readonly now: Date;
	/** The person whose book it is: the loader names it on the book row. */
	readonly userId: string;
	/** The device's sealed frozen values, so the book is valued as the budget figures value it. */
	readonly sealed?: SealedFrozenSource;
	/**
	 * The device's sealed month closes, for a protected account: the movement
	 * gate reads the previous month's close from them, never from the store's
	 * `monthCloses`. Read by the gate only, so `momentOf` does not carry it.
	 */
	readonly sealedCloses?: SealedCloseSource;
}

/** The moment of a write input, with the sealed source carried along. */
export const momentOf = (input: MovementMoment): MovementMoment => ({
	now: input.now,
	userId: input.userId,
	sealed: input.sealed,
});

/** The parsed data of a zod schema, without importing zod: the engine package does not depend on it. */
export type Parsed<S> = S extends {
	safeParse(
		input: unknown,
	): { success: true; data: infer D } | { success: false };
}
	? D
	: never;

/** A body that does not fit the v1 route's schema, or has more decimals than the book's currency: the route's 400, not a budget refusal. */
export class MovementBodyError extends InvalidInputError {}

/** Why a movement is left to the server, as a code the phone can map. */
export type MovementOnlineReason =
	/** A batch of several items: only a single item is booked on the device. */
	| "batch"
	/** The budget has a value this app does not know or lacks a block. */
	| "budget_unreadable";

export const MOVEMENT_ONLINE = "This movement is handled online";

/** The write leaves this movement to the server; nothing was written. */
export class MovementOnlineError extends InvalidInputError {
	constructor(readonly reason: MovementOnlineReason) {
		super(MOVEMENT_ONLINE);
	}
}

interface BodySchema<D> {
	safeParse(input: unknown):
		| { readonly success: true; readonly data: D }
		| {
				readonly success: false;
				readonly error: { readonly issues: readonly { message: string }[] };
		  };
}

/**
 * The body as the v1 route's own schema reads it, before anything else, as the
 * route does. The refusal is the schema's first issue.
 */
export function parseBody<S extends BodySchema<unknown>>(
	schema: S,
	input: unknown,
): Parsed<S> {
	const parsed = schema.safeParse(input);
	if (!parsed.success)
		throw new MovementBodyError(
			parsed.error.issues[0]?.message ?? "Invalid input",
		);
	return parsed.data as Parsed<S>;
}

/** The book's currency, or the home currency before there is a book: the one the server turns an amount's text into minor units with. */
export function amountCurrency(r: Repos): string {
	return r.budget.book()?.currency ?? r.settings.require().homeCurrency;
}

/** An amount's text as minor units of `currency`, refusing a digit beyond the currency's decimals (the route's 400) and never rounding. */
export function minorOf(
	text: string,
	currency: string,
	/** The field named in the refusal: the server's text conversion names the key it converts. */
	field = "amount",
): Minor {
	const message = excessDecimals(text, currency, field);
	if (message !== null) throw new MovementBodyError(message);
	return toMinor(text, currency);
}

/** What the movement rules read, or a refusal: no book is the server's NO_BOOK; a budget this app cannot read is the server's to answer. */
export async function stateOf(
	r: Repos,
	who: MovementMoment,
): Promise<DeviceMovementState> {
	try {
		const state = await r.budget.movementState(who.userId, who.now, who.sealed);
		if (!state) throw new EnvelopeError("NO_BOOK", "start a budget first");
		return state;
	} catch (e) {
		if (e instanceof BudgetUnreadable)
			throw new MovementOnlineError("budget_unreadable");
		throw e;
	}
}

type StoredRow = TableRows["budgetMovements"];

/** A new movement as the row the device stores (and the sync would bring back): the book currency as decimal text. */
export function storedRowOf(
	r: NewMovement,
	bookId: string,
	currency: string,
): StoredRow {
	return {
		id: r.id,
		bookId,
		month: r.month,
		fromEnvelopeId: r.from,
		toEnvelopeId: r.to,
		amount: fromMinor(r.minor, currency).toFixed(),
		kind: r.kind,
		batchId: r.batchId,
		revertsId: r.revertsId ?? null,
		sourceExpenseId: null,
	};
}

/** One money amount of the answer. */
export interface MovementMoney {
	readonly minor: Minor;
	readonly currency: string;
}

/** The answer of a movement write: the v1 `MovementResult` (movementResultSchema), RC-5. */
export interface MovementAnswerRows {
	readonly movements: readonly {
		readonly id: string;
		readonly month: MonthKey;
		readonly from: string | null;
		readonly to: string | null;
		readonly amount: MovementMoney;
		readonly kind: MovementKind;
		readonly batchId: string | null;
		readonly revertsId: string | null;
		readonly createdAt: string;
	}[];
	/** Every envelope the write moved, with its Left in the month it was moved in. */
	readonly envelopes: readonly {
		readonly id: string;
		readonly before: MovementMoney;
		readonly after: MovementMoney;
	}[];
	readonly toAssign: {
		readonly before: MovementMoney;
		readonly after: MovementMoney;
	};
}

/**
 * Reads back what was written and how it moved each envelope and To assign,
 * as the server's `result`: rows in id order, each envelope once (listed where
 * it first appears, in the month of the last row that names it), Left read in
 * that month before and after. `createdAt` is `now`: a device row keeps none (the
 * server's answer to a replay names the first write's), and nothing reads it.
 */
export function movementAnswer(
	before: DeviceMovementState,
	after: DeviceMovementState,
	rows: readonly StoredRow[],
	now: Date,
): MovementAnswerRows {
	const currency = before.snapshot.currency;
	const money = (minor: Minor): MovementMoney => ({ minor, currency });
	const stored = [...rows].sort((a, b) =>
		a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
	);
	const touched = new Map<string, MonthKey>();
	for (const r of stored) {
		if (r.fromEnvelopeId) touched.set(r.fromEnvelopeId, r.month);
		if (r.toEnvelopeId) touched.set(r.toEnvelopeId, r.month);
	}
	return {
		movements: stored.map((r) => ({
			id: r.id,
			month: r.month,
			from: r.fromEnvelopeId,
			to: r.toEnvelopeId,
			amount: money(toMinor(String(r.amount), currency)),
			kind: r.kind as MovementKind,
			batchId: r.batchId,
			revertsId: r.revertsId,
			createdAt: now.toISOString(),
		})),
		envelopes: [...touched].map(([id, month]) => ({
			id,
			before: money(before.snapshot.left(id, month)),
			after: money(after.snapshot.left(id, month)),
		})),
		toAssign: {
			before: money(before.toAssign),
			after: money(after.toAssign),
		},
	};
}

/**
 * Appends the rows. A client id that already names another row reads as a
 * reused id, as the server's primary key collision does (createRows); the
 * transaction the caller runs in throws it all away.
 */
export function insertRows(
	r: Repos,
	state: DeviceMovementState,
	rows: readonly NewMovement[],
): StoredRow[] {
	const currency = state.snapshot.currency;
	return rows.map((row) => {
		const stored = storedRowOf(row, state.bookId, currency);
		try {
			r.budgetMovements.book(stored);
		} catch (e) {
			if (e instanceof IdTakenError)
				throw new EnvelopeError(
					"ID_REUSED",
					"that id was already used for another change",
				);
			throw e;
		}
		return stored;
	});
}

/** The stored rows of the book that `matches` names, or the refusal when they are not a retry of this write (`ID_REUSED`). */
export function replayedRows(
	r: Repos,
	state: DeviceMovementState,
	where: (row: StoredRow) => boolean,
	matches: (rows: readonly StoredMovementRow[]) => boolean,
): StoredRow[] | null {
	const existing = r.budgetMovements
		.list()
		.filter((m) => m.bookId === state.bookId && where(m));
	if (existing.length === 0) return null;
	if (!matches(existing))
		throw new EnvelopeError(
			"ID_REUSED",
			"that id was already used for another change",
		);
	return existing;
}
