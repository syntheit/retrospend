/**
 * What a movement write reads before it writes (movement.service.ts): the
 * book's state under its advisory lock, as a domain MovementSnapshot plus what
 * only the server needs. The rules themselves (month and envelope checks,
 * the caps) live in @retrospend/domain/envelope/movement.
 */

import { computeBook } from "@retrospend/domain/envelope/engine";
import { EnvelopeError } from "@retrospend/domain/envelope/errors";
import type { MovementSnapshot } from "@retrospend/domain/envelope/movement";
import type { Minor, MonthKey } from "@retrospend/domain/envelope/types";
import type { Prisma } from "~prisma";
import { findPersonalBook, type LoadedBook, loadBook } from "./inputs";

type Tx = Prisma.TransactionClient;

export type {
	MovementKind as Kind,
	NewMovement,
} from "@retrospend/domain/envelope/movement";

export interface Snapshot extends MovementSnapshot {
	loaded: LoadedBook;
	toAssign: Minor;
}

/** One writer per book at a time (02 §2): movements and the month close. */
export async function lockBook(tx: Tx, bookId: string) {
	await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`budget_book:${bookId}`}))`;
}

export async function snapshot(
	tx: Tx,
	userId: string,
	now: Date,
): Promise<Snapshot> {
	const loaded = await loadBook(tx, userId, { now });
	if (!loaded) throw new EnvelopeError("NO_BOOK", "start a budget first");
	const state = computeBook(loaded.input);
	const row = (id: string, month: MonthKey) =>
		state.month(month).envelopes.get(id);
	const c = loaded.input.currentMonth;
	return {
		loaded,
		currency: loaded.book.currency,
		envelopes: loaded.book.envelopes.map((e) => ({
			id: e.id,
			archived: e.archived,
		})),
		left: (id, month) => row(id, month)?.left ?? 0,
		assigned: (id, month) => row(id, month)?.assigned ?? 0,
		poolAssigned: (month) => state.month(month).totals.assigned,
		toAssign: state.toAssign(c).total,
		current: c,
	};
}

/** Locks the user's book and reads it after the lock, so caps see every committed write. */
export async function lockedSnapshot(
	tx: Tx,
	userId: string,
	now: Date,
): Promise<Snapshot> {
	const book = await findPersonalBook(tx, userId);
	if (!book) throw new EnvelopeError("NO_BOOK", "start a budget first");
	await lockBook(tx, book.id);
	return snapshot(tx, userId, now);
}
