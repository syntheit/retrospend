/**
 * Read models of the envelope budget on a given transaction: the month
 * view, the verdict, Left to spend, Use my plan's proposal, cover sources
 * and history. Figures and previews call these inside their transaction;
 * read.service.ts opens one per request for the transports.
 */

import { moneyInEntries } from "@retrospend/domain/envelope/entries";
import { EnvelopeError } from "@retrospend/domain/envelope/errors";
import {
	type MonthRead as DomainMonthRead,
	type MonthViewSource,
	monthViewFrom,
	owedInputOf,
} from "@retrospend/domain/envelope/month-read";
import type { Minor, MonthKey } from "@retrospend/domain/envelope/types";
import { toMinor } from "@retrospend/domain/envelope/units";
import type {
	CoverOverview,
	FillFromTargetsOutput,
	HistoryInput,
	HistoryOutput,
} from "~/lib/schemas/envelope";
import type { Prisma } from "~prisma";
import type { CloseRow } from "./close-rows";
import { savedPlanLines } from "./draft-store";
import { groupBaseFor } from "./income-history";
import { type BookRow, loadBook } from "./inputs";
import { planFundingIn } from "./limit-target";
import { coverOverview, fillFromTargets } from "./planning";

type Tx = Prisma.TransactionClient;

export type MonthRead = DomainMonthRead<BookRow, CloseRow>;

/**
 * Month views per transaction: a preview reads several figures before and
 * after its write, and each reads the same view. Writers call
 * forgetMonthViews(tx) after they write, so the after side sees the write.
 */
const views = new WeakMap<object, Map<string, Promise<MonthRead | null>>>();

export function forgetMonthViews(tx: Tx) {
	views.delete(tx);
}

/** Null when the user has no book (Just track). Memoized per transaction until its next write. */
export function monthViewIn(
	tx: Tx,
	userId: string,
	now: Date,
	month?: MonthKey,
): Promise<MonthRead | null> {
	let byKey = views.get(tx);
	if (!byKey) {
		byKey = new Map();
		views.set(tx, byKey);
	}
	const key = `${userId}:${month ?? "current"}`;
	const cached = byKey.get(key);
	if (cached) return cached;
	const view = computeMonthView(tx, userId, now, month);
	byKey.set(key, view);
	view.catch(() => byKey.delete(key));
	return view;
}

export function prismaMonthViewSource(
	tx: Tx,
	userId: string,
): MonthViewSource<BookRow, CloseRow> {
	return {
		loadBook: (ctx) => loadBook(tx, userId, ctx),
		groupBase: (loaded, month) => groupBaseFor(tx, loaded, month),
		planFunding: (loaded, month) =>
			planFundingIn(tx, {
				bookId: loaded.row.id,
				month,
				currency: loaded.book.currency,
			}),
		startingBalanceEntry: async (loaded, id) => {
			const row = await tx.expense.findUnique({ where: { id } });
			return row ? moneyInEntries([row], loaded.valuer)[0] : undefined;
		},
	};
}

function computeMonthView(
	tx: Tx,
	userId: string,
	now: Date,
	month?: MonthKey,
): Promise<MonthRead | null> {
	return monthViewFrom(prismaMonthViewSource(tx, userId), now, month);
}

export { monthViewFrom, owedInputOf };

async function requireView(
	tx: Tx,
	userId: string,
	now: Date,
	month?: MonthKey,
) {
	const view = await monthViewIn(tx, userId, now, month);
	if (!view) throw new EnvelopeError("NO_BOOK", "start a budget first");
	return view;
}

export async function fillFromTargetsIn(
	tx: Tx,
	userId: string,
	now: Date,
	month?: MonthKey,
	amount?: Minor,
): Promise<FillFromTargetsOutput> {
	const view = await requireView(tx, userId, now, month);
	if (view.dto.month.state === "CLOSED")
		throw new EnvelopeError("MONTH_CLOSED", "that month has closed");
	const plan = await savedPlanLines(tx, view.dto.book.id, view.dto.month.key);
	return fillFromTargets(view.dto, amount, plan);
}

export async function coverSourcesIn(
	tx: Tx,
	userId: string,
	now: Date,
	envelopeId: string,
	month?: MonthKey,
): Promise<CoverOverview> {
	const view = await requireView(tx, userId, now, month);
	return coverOverview(view.dto, envelopeId);
}

/** Movements newest first, with whether each can still be undone (D28). */
export async function historyIn(
	tx: Tx,
	userId: string,
	now: Date,
	input: HistoryInput,
): Promise<HistoryOutput> {
	const loaded = await loadBook(tx, userId, { now });
	if (!loaded) throw new EnvelopeError("NO_BOOK", "start a budget first");
	const cursor = input.cursor
		? await tx.budgetMovement.findFirst({
				where: { id: input.cursor, bookId: loaded.row.id },
			})
		: null;
	const rows = await tx.budgetMovement.findMany({
		where: {
			bookId: loaded.row.id,
			...(input.month ? { month: input.month } : {}),
			// Both filters are ORs, so they go under one AND instead of spread keys overwriting each other.
			AND: [
				input.envelopeId
					? {
							OR: [
								{ fromEnvelopeId: input.envelopeId },
								{ toEnvelopeId: input.envelopeId },
							],
						}
					: {},
				cursor
					? {
							OR: [
								{ createdAt: { lt: cursor.createdAt } },
								{ createdAt: cursor.createdAt, id: { lt: cursor.id } },
							],
						}
					: {},
			],
		},
		orderBy: [{ createdAt: "desc" }, { id: "desc" }],
		take: input.limit + 1,
	});
	const page = rows.slice(0, input.limit);
	const reverted = new Set(
		(
			await tx.budgetMovement.findMany({
				where: { revertsId: { in: page.map((r) => r.id) } },
				select: { revertsId: true },
			})
		).map((r) => r.revertsId),
	);
	const edits = new Set(
		(
			await tx.envelopeChange.findMany({
				where: {
					bookId: loaded.row.id,
					id: { in: page.flatMap((r) => (r.batchId ? [r.batchId] : [])) },
				},
				select: { id: true },
			})
		).map((c) => c.id),
	);
	const H = loaded.book.currency;
	return {
		items: page.map((r) => ({
			id: r.id,
			month: r.month,
			from: r.fromEnvelopeId,
			to: r.toEnvelopeId,
			amount: { minor: toMinor(r.amount.toString(), H), currency: H },
			kind: r.kind,
			batchId: r.batchId,
			revertsId: r.revertsId,
			createdAt: r.createdAt,
			canUndo:
				r.kind !== "UNDO" &&
				!reverted.has(r.id) &&
				// An envelope edit is undone as a whole, by envelope.undoChange.
				!(r.batchId && edits.has(r.batchId)) &&
				r.month >= loaded.input.currentMonth,
		})),
		nextCursor: rows.length > input.limit ? (page.at(-1)?.id ?? null) : null,
	};
}
