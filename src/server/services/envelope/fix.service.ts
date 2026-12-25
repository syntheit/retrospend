/**
 * Writes that follow a month close (SPEC §5.5, §5.13, D23), each one batch
 * in the current month, undone as one (D28):
 *
 * - carryOverspend (owner Q3, D40): "Take it from November's Dining
 *   instead": one CARRY_OVERSPEND from the envelope to To assign, at most
 *   what it went over in the month that just closed, less what was already
 *   carried. It may leave the envelope negative (B5).
 * - fixNegative (D23): a negative To assign back to 0 from the envelopes
 *   with the most Left (FIX_NEGATIVE), each at most what it holds.
 * - resetEnvelopes (Welcome back "Start fresh", S26): every envelope's Left
 *   goes to 0 through To assign (RESET); envelopes, targets, rules and
 *   history stay.
 *
 * Same rules as movement.service: the book's lock first, idempotent on
 * client ids, every touched envelope reported before and after (RC-5).
 */
import { randomUUID } from "node:crypto";
import { EnvelopeError } from "@retrospend/domain/envelope/errors";
import type { Minor } from "@retrospend/domain/envelope/types";
import type {
	CarryOverspendInput,
	MovementResult,
} from "~/lib/schemas/envelope";
import type { Prisma } from "~prisma";
import { checkCarry } from "./carry-cap";
import { insert, replay, result } from "./movement.service";
import {
	lockedSnapshot,
	type NewMovement,
	type Snapshot,
} from "./movement-state";

type Tx = Prisma.TransactionClient;

const openEnvelopes = (s: Snapshot) =>
	s.loaded.book.envelopes.filter((e) => !e.archived);

/** A batch retry returns what it wrote; a reused id with other rows is refused. */
async function again(
	tx: Tx,
	userId: string,
	now: Date,
	s: Snapshot,
	batchId: string,
	kind: NewMovement["kind"],
) {
	return replay(tx, userId, now, s, { batchId }, (rows) =>
		rows.every((r) => r.kind === kind),
	);
}

async function write(
	tx: Tx,
	userId: string,
	now: Date,
	s: Snapshot,
	rows: NewMovement[],
): Promise<MovementResult> {
	if (rows.length === 0)
		throw new EnvelopeError("INVALID", "there is nothing to change");
	await insert(tx, s, userId, rows);
	return result(
		tx,
		userId,
		now,
		s,
		rows.map((r) => r.id),
	);
}

export async function carryOverspend(
	tx: Tx,
	userId: string,
	input: CarryOverspendInput,
	now: Date,
): Promise<MovementResult> {
	const s = await lockedSnapshot(tx, userId, now);
	const row: NewMovement = {
		id: input.id,
		month: s.current,
		from: input.envelopeId,
		to: null,
		minor: input.amountMinor,
		kind: "CARRY_OVERSPEND",
		batchId: null,
	};
	const retry = await replay(tx, userId, now, s, { id: input.id }, (rows) =>
		rows.every(
			(r) =>
				r.kind === "CARRY_OVERSPEND" && r.fromEnvelopeId === input.envelopeId,
		),
	);
	if (retry) return retry;
	await checkCarry(tx, s, input);
	return write(tx, userId, now, s, [row]);
}

export async function fixNegative(
	tx: Tx,
	userId: string,
	input: { batchId: string },
	now: Date,
): Promise<MovementResult> {
	const s = await lockedSnapshot(tx, userId, now);
	const retry = await again(tx, userId, now, s, input.batchId, "FIX_NEGATIVE");
	if (retry) return retry;
	let short: Minor = -s.toAssign;
	const rows: NewMovement[] = [];
	const sources = openEnvelopes(s)
		.map((e) => ({ id: e.id, left: s.left(e.id, s.current) }))
		.filter((e) => e.left > 0)
		.sort((a, b) => b.left - a.left || (a.id < b.id ? -1 : 1));
	for (const e of sources) {
		if (short <= 0) break;
		const take = Math.min(e.left, short);
		short -= take;
		rows.push({
			id: randomUUID(),
			month: s.current,
			from: e.id,
			to: null,
			minor: take,
			kind: "FIX_NEGATIVE",
			batchId: input.batchId,
		});
	}
	return write(tx, userId, now, s, rows);
}

export async function resetEnvelopes(
	tx: Tx,
	userId: string,
	input: { batchId: string },
	now: Date,
): Promise<MovementResult> {
	const s = await lockedSnapshot(tx, userId, now);
	const retry = await again(tx, userId, now, s, input.batchId, "RESET");
	if (retry) return retry;
	const rows: NewMovement[] = [];
	for (const e of openEnvelopes(s)) {
		const left = s.left(e.id, s.current);
		if (left === 0) continue;
		rows.push({
			id: randomUUID(),
			month: s.current,
			from: left > 0 ? e.id : null,
			to: left > 0 ? null : e.id,
			minor: Math.abs(left),
			kind: "RESET",
			batchId: input.batchId,
		});
	}
	return write(tx, userId, now, s, rows);
}
