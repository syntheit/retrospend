/**
 * How much of the overspend of the month that just closed an envelope can
 * still take from this month: what it went over, less what it already carried.
 */
import { addMonths } from "@retrospend/domain/envelope/calendar";
import { EnvelopeError } from "@retrospend/domain/envelope/errors";
import type { Minor } from "@retrospend/domain/envelope/types";
import { toMinor } from "@retrospend/domain/envelope/units";
import type { Prisma } from "~prisma";
import type { Snapshot } from "./movement-state";

type Tx = Prisma.TransactionClient;

const openEnvelopes = (s: Snapshot) =>
	s.loaded.book.envelopes.filter((e) => !e.archived);

/**
 * What each envelope already carried into `month` from the overspend of the
 * month before, net of undos (minor units, envelopes with none left out).
 */
export async function carriedOverspend(
	tx: Tx,
	bookId: string,
	month: number,
	currency: string,
	envelopeId?: string,
): Promise<Map<string, Minor>> {
	const rows = await tx.budgetMovement.findMany({
		where: {
			bookId,
			month,
			kind: "CARRY_OVERSPEND",
			...(envelopeId ? { fromEnvelopeId: envelopeId } : {}),
		},
		select: { id: true, amount: true, fromEnvelopeId: true },
	});
	const undone = new Set(
		(
			await tx.budgetMovement.findMany({
				where: { revertsId: { in: rows.map((r) => r.id) } },
				select: { revertsId: true },
			})
		).map((r) => r.revertsId),
	);
	const out = new Map<string, Minor>();
	for (const r of rows) {
		if (undone.has(r.id) || !r.fromEnvelopeId) continue;
		const minor = toMinor(r.amount.toString(), currency);
		out.set(r.fromEnvelopeId, (out.get(r.fromEnvelopeId) ?? 0) + minor);
	}
	for (const [id, minor] of out) if (minor === 0) out.delete(id);
	return out;
}

/** What `envelopeId` already carried from last month's overspend into this month, net of undos. */
async function carriedAlready(tx: Tx, s: Snapshot, envelopeId: string) {
	const carried = await carriedOverspend(
		tx,
		s.loaded.row.id,
		s.current,
		s.loaded.book.currency,
		envelopeId,
	);
	return carried.get(envelopeId) ?? 0;
}

/**
 * What each open envelope can still take from this month for the overspend of
 * the month that just closed: what it is over there now (late expenses
 * included), less what it already carried. The same cap carryOverspend
 * enforces; envelopes with nothing left to take are left out.
 */
export async function carryCaps(
	tx: Tx,
	s: Snapshot,
): Promise<Map<string, Minor>> {
	const out = new Map<string, Minor>();
	const closed = addMonths(s.current, -1);
	if (closed < s.loaded.book.startMonth) return out;
	const carried = await carriedOverspend(
		tx,
		s.loaded.row.id,
		s.current,
		s.loaded.book.currency,
	);
	for (const e of openEnvelopes(s)) {
		const cap = Math.max(0, -s.left(e.id, closed)) - (carried.get(e.id) ?? 0);
		if (cap > 0) out.set(e.id, cap);
	}
	return out;
}

/** Refuses to carry more than that. */
export async function checkCarry(
	tx: Tx,
	s: Snapshot,
	input: { envelopeId: string; amountMinor: Minor },
): Promise<void> {
	const closed = addMonths(s.current, -1);
	if (closed < s.loaded.book.startMonth)
		throw new EnvelopeError("INVALID", "no month has closed yet");
	if (!openEnvelopes(s).some((e) => e.id === input.envelopeId))
		throw new EnvelopeError("NOT_FOUND", "no such envelope");
	const over = Math.max(0, -s.left(input.envelopeId, closed));
	const cap = over - (await carriedAlready(tx, s, input.envelopeId));
	if (input.amountMinor > cap)
		throw new EnvelopeError(
			"OVER_CAP",
			"that is more than it went over",
			Math.max(0, cap),
		);
}
