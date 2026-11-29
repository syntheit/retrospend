/**
 * envelope.assign, envelope.move and envelope.cover on the device: the
 * server's movement writes (src/server/services/envelope/movement.service.ts)
 * over the store, in the server's order:
 *
 *   the v1 body (contract schema, then the digits the currency has),
 *   the book (NO_BOOK), replay of a retry, checkMonth, then the rules.
 *
 * Every rule is the domain's (envelope/movement); this file loads the
 * Snapshot from the device's rows (movement-snapshot.ts), writes the rows the
 * domain built and answers as the server does (RC-5, movement-kit.ts). It
 * decides nothing about a movement.
 *
 * - Only a single item is booked: a batch (several items) is the server's
 *   (MovementOnlineError). Batches have no phone caller.
 * - Every id is the caller's: the movement's, or the batch's and its item's.
 *   An id already in use is ID_REUSED unless the stored rows are the same
 *   write, which answers as the first call did (a replay, before checkMonth).
 * - A SET's delta is computed here for the preview; the server computes it
 *   again at send (it may differ if the book moved), so the write compare
 *   leaves it out (write-parity-movement.ts). A zero delta writes no rows.
 * - A refusal is the domain's EnvelopeError (its code, its words, and
 *   availableMinor on a cap); a body the route's schema refuses is a
 *   MovementBodyError. Nothing is written for either.
 *
 * Run through LocalDb.write or LocalDb.preview.
 */
import {
	assignInputSchema,
	coverInputSchema,
	moveInputSchema,
} from "@retrospend/api-contract/budget";
import {
	type AssignRequest,
	assignRows,
	checkMonth,
	type MoveRequest,
	matchesAssign,
	moveRow,
	sameRow,
} from "@retrospend/domain/envelope/movement";
import type { WriteFn } from "./local-db";
import {
	amountCurrency,
	insertRows,
	type MovementAnswerRows,
	type MovementMoment,
	MovementOnlineError,
	minorOf,
	movementAnswer,
	type Parsed,
	parseBody,
	replayedRows,
	stateOf,
} from "./movement-kit";
import type { DeviceMovementState } from "./movement-snapshot";
import type { Repos } from "./repos";

export const MOVEMENT_ASSIGN = "envelope.assign";
export const MOVEMENT_MOVE = "envelope.move";
export const MOVEMENT_COVER = "envelope.cover";

/** The v1 body of an assign (assignInputSchema): amounts as decimal text, one item. */
export type AssignBody = Parsed<typeof assignInputSchema>;
/** The v1 body of a move or a take back (moveInputSchema). */
export type MoveBody = Parsed<typeof moveInputSchema>;
/** The v1 body of a cover (coverInputSchema). */
export type CoverBody = Parsed<typeof coverInputSchema>;

/** A write's input: the body, the person and the instant. */
export type AssignInput = AssignBody & MovementMoment;
export type MoveInput = MoveBody & MovementMoment;
export type CoverInput = CoverBody & MovementMoment;

/** What a write answers: the v1 `MovementResult`. */
export type MovementResult = MovementAnswerRows;

/**
 * Writes `rows` (none for a zero delta) and answers from the book as it was
 * and as it is after them.
 */
async function writeAndAnswer(
	r: Repos,
	who: MovementMoment,
	before: DeviceMovementState,
	rows: Parameters<typeof insertRows>[2],
): Promise<MovementResult> {
	const stored = insertRows(r, before, rows);
	const after = await stateOf(r, who);
	return movementAnswer(before, after, stored, who.now);
}

export function assignEnvelope(input: AssignInput): WriteFn<MovementResult> {
	return async (r) => {
		const body = parseBody(assignInputSchema, input);
		// A single item only; the rest of a batch is the server's.
		const [item, ...rest] = body.items;
		if (!item || rest.length > 0) throw new MovementOnlineError("batch");
		const currency = amountCurrency(r);
		const request: AssignRequest = {
			batchId: body.batchId,
			month: body.month,
			mode: body.mode,
			items: [
				{
					id: item.id,
					envelopeId: item.envelopeId,
					amountMinor: minorOf(item.amount, currency),
				},
			],
		};
		const who: MovementMoment = { now: input.now, userId: input.userId };
		const state = await stateOf(r, who);
		const again = replayedRows(
			r,
			state,
			(m) => m.batchId === body.batchId,
			matchesAssign(request, state.snapshot.currency),
		);
		if (again) return movementAnswer(state, state, again, input.now);
		checkMonth(request.month, state.snapshot);
		return writeAndAnswer(r, who, state, assignRows(request, state.snapshot));
	};
}

/** The write behind a move and a cover: one row, or the refusal. */
async function moveWith(
	r: Repos,
	who: MovementMoment,
	request: MoveRequest,
): Promise<MovementResult> {
	const state = await stateOf(r, who);
	const row = {
		id: request.id,
		month: request.month,
		from: request.from,
		to: request.to,
		minor: request.amountMinor,
		kind: request.kind,
		batchId: null,
	};
	const currency = state.snapshot.currency;
	const again = replayedRows(
		r,
		state,
		(m) => m.id === request.id,
		(rows) => rows.every((x) => sameRow(x, row, currency)),
	);
	if (again) return movementAnswer(state, state, again, who.now);
	checkMonth(request.month, state.snapshot);
	return writeAndAnswer(r, who, state, [moveRow(request, state.snapshot)]);
}

export function moveMoney(input: MoveInput): WriteFn<MovementResult> {
	return async (r) => {
		const body = parseBody(moveInputSchema, input);
		const currency = amountCurrency(r);
		return moveWith(
			r,
			{ now: input.now, userId: input.userId },
			{
				id: body.id,
				month: body.month,
				from: body.from,
				to: body.to,
				amountMinor: minorOf(body.amount, currency),
				kind: body.kind,
			},
		);
	};
}

/** Cover an overspent envelope: a COVER move into it from To assign or another envelope (SPEC §6.5), as the server's `cover`. */
export function coverEnvelope(input: CoverInput): WriteFn<MovementResult> {
	return async (r) => {
		const body = parseBody(coverInputSchema, input);
		const currency = amountCurrency(r);
		return moveWith(
			r,
			{ now: input.now, userId: input.userId },
			{
				id: body.id,
				month: body.month,
				from: body.from,
				to: body.envelopeId,
				amountMinor: minorOf(body.amount, currency),
				kind: "COVER",
			},
		);
	};
}
