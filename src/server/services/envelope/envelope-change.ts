/**
 * The change log of envelope edits (envelope_change): what each edit changed,
 * kept server side so its undo is exact and a client never sends the old
 * state back. `before` holds ids, amounts and flags only; a
 * name before a rename has its own column. Every log row is written in the
 * edit's transaction, so a preview that rolls back leaves none.
 */

import { EnvelopeError } from "@retrospend/domain/envelope/errors";
import { z } from "zod";
import { targetSnapshotSchema } from "~/lib/schemas/envelope-book";
import type { Prisma } from "~prisma";

type Tx = Prisma.TransactionClient;

const idSchema = z.string().min(1);
const linkSchema = z.object({
	categoryId: idSchema,
	from: idSchema.nullable(),
	to: idSchema.nullable(),
});

/** A row that pointed at an envelope `from` before the edit. */
const fromSchema = z.object({ id: idSchema, from: idSchema });

const kindState = {
	rule: z.enum(["CARRY", "RETURN", "SWEEP"]),
	sweepTo: idSchema.nullable(),
};

/** Links, plus the movement rows an edit wrote (undone as a batch). */
const moved = {
	links: z.array(linkSchema),
	movementIds: z.array(idSchema),
};

/**
 * Set when closed months kept where the projects in `routes` counted. An edit
 * from before they did had moved them, so its undo moves them back.
 */
const routesKept = z.literal(true).optional();

export const beforeSchemas = {
	SET_TARGET: z.object({
		target: targetSnapshotSchema,
		leftoverRule: kindState.rule,
		leftoverSweepToId: kindState.sweepTo,
	}),
	CREATE: z.object(moved),
	UPDATE: z.object({
		...moved,
		groupId: z.object({ from: idSchema.nullable() }).nullable(),
		sortOrder: z.number().int().nullable(),
	}),
	MERGE: z.object({
		...moved,
		sources: z.array(idSchema),
		target: targetSnapshotSchema,
		leftoverRule: kindState.rule,
		leftoverSweepToId: kindState.sweepTo,
		rules: z.array(fromSchema),
		routes: z.array(fromSchema),
		routesKept,
		sweeps: z.array(
			z.object({
				envelopeId: idSchema,
				from: idSchema,
				rule: kindState.rule,
			}),
		),
		groupMains: z.array(z.object({ groupId: idSchema, from: idSchema })),
		payoffFrom: idSchema.nullable(),
	}),
	ARCHIVE: z.object({
		...moved,
		routes: z.array(idSchema),
		routesKept,
		groupMains: z.array(idSchema),
	}),
	CONFIRM_STARTING_MONEY: z.object({
		expenseId: idSchema.nullable(),
		/** The OUT Adjustment written when the budget held more than you have. */
		adjustmentId: idSchema.nullable().default(null),
	}),
} as const;

export type ChangeKind = keyof typeof beforeSchemas;
export type Before<K extends ChangeKind> = z.infer<(typeof beforeSchemas)[K]>;

/** A client id is used once: a repeat of a finished edit is refused, never written twice. */
export async function assertNewChange(tx: Tx, id: string) {
	const used = await tx.envelopeChange.findUnique({
		where: { id },
		select: { id: true },
	});
	if (used)
		throw new EnvelopeError(
			"ID_REUSED",
			"that id was already used for another change",
		);
}

/**
 * The stamp the next edit of a book gets: `now`, or one millisecond after the
 * newest edit when that is not earlier. Two edits made in one millisecond
 * (a device sends its queue back to back) still have an order, which is the
 * order newerChanges and the newest-only undo read. Edits of a book run one
 * at a time under its lock (`begin`), so the newest stamp read here is final.
 */
async function nextStamp(tx: Tx, bookId: string, now: Date) {
	const last = await tx.envelopeChange.findFirst({
		where: { bookId },
		orderBy: [{ createdAt: "desc" }, { id: "desc" }],
		select: { createdAt: true },
	});
	return last && last.createdAt.getTime() >= now.getTime()
		? new Date(last.createdAt.getTime() + 1)
		: now;
}

export async function recordChange<K extends ChangeKind>(
	tx: Tx,
	p: {
		id: string;
		bookId: string;
		userId: string;
		kind: K;
		envelopeId: string | null;
		previousName?: string;
		before: Before<K>;
		now: Date;
	},
) {
	await tx.envelopeChange.create({
		data: {
			createdAt: await nextStamp(tx, p.bookId, p.now),
			id: p.id,
			bookId: p.bookId,
			kind: p.kind,
			envelopeId: p.envelopeId,
			previousName: p.previousName ?? null,
			before: p.before as Prisma.InputJsonValue,
			actorUserId: p.userId,
		},
	});
}

/** The stored edit; a missing, foreign or already undone one is refused. */
export async function loadChange(tx: Tx, bookId: string, id: string) {
	const row = await tx.envelopeChange.findFirst({ where: { id, bookId } });
	if (!row) throw new EnvelopeError("NOT_FOUND", "no such change");
	if (row.undoneAt)
		throw new EnvelopeError("ALREADY_UNDONE", "that change was already undone");
	return row;
}

/** What the edit stored, checked against its kind's shape. */
export function parseBefore<K extends ChangeKind>(
	kind: K,
	raw: unknown,
): Before<K> {
	const parsed = beforeSchemas[kind].safeParse(raw);
	if (!parsed.success)
		throw new EnvelopeError("INVALID", "that change cannot be undone");
	return parsed.data as Before<K>;
}

const MOVES_LINKS: readonly string[] = ["CREATE", "UPDATE", "MERGE", "ARCHIVE"];

/** The categories an edit moved (none for edits that leave links alone). */
function movedCategories(kind: string, raw: unknown): string[] {
	if (!MOVES_LINKS.includes(kind)) return [];
	const links = (raw as { links?: Array<{ categoryId: string }> } | null)
		?.links;
	return (links ?? []).map((l) => l.categoryId);
}

/**
 * Edits made after `row` that its undo would trample: a newer edit of the
 * same envelopes, or one that moved any of the same categories (undoing the
 * older one would pull a category back from under the newer one and shift
 * Lefts). Edits already undone do not count.
 */
export async function newerChanges(
	tx: Tx,
	bookId: string,
	row: { kind: string; before: unknown; createdAt: Date },
	envelopeIds: readonly string[],
) {
	const newer = await tx.envelopeChange.findMany({
		where: { bookId, undoneAt: null, createdAt: { gt: row.createdAt } },
		select: { kind: true, envelopeId: true, before: true },
	});
	const mine = new Set(movedCategories(row.kind, row.before));
	return newer.filter(
		(n) =>
			(n.envelopeId !== null && envelopeIds.includes(n.envelopeId)) ||
			movedCategories(n.kind, n.before).some((c) => mine.has(c)),
	).length;
}
