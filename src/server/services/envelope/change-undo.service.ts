/**
 * The undo of an envelope edit (target, create, update, combine, archive,
 * starting money): puts back what the edit stored in envelope_change, never
 * what a client sends. Money the edit moved is taken back with mirror UNDO
 * rows (a batch undoes as one, D28). Only the newest edit of an envelope can
 * be undone, so an undo never overwrites a later change.
 *
 * A created envelope with no money history is deleted; one the edit moved
 * spending through keeps its (zeroed) history and is archived instead,
 * because the movement ledger is append-only and its rows keep the envelope.
 */
import { randomUUID } from "node:crypto";
import {
	type IdTarget,
	idsIn,
} from "@retrospend/api-contract/protection-row-ids";
import { EnvelopeError } from "@retrospend/domain/envelope/errors";
import { toMinor } from "@retrospend/domain/envelope/units";
import type {
	UndoChangeInput,
	UndoChangeResult,
} from "~/lib/schemas/envelope-crud";
import type { Prisma } from "~prisma";
import { removeAdjustment } from "./adjustment";
import { begin, restoreLinks, writeAndList } from "./crud-shared";
import {
	type Before,
	loadChange,
	newerChanges,
	parseBefore,
} from "./envelope-change";
import { assertEnvelopeVersion, versionOf } from "./envelope-version";
import { forgetMonthViews } from "./month-read";
import type { NewMovement, Snapshot } from "./movement-state";
import { changeRoutes } from "./project-routes";
import { restoreTarget } from "./target.service";

type Tx = Prisma.TransactionClient;

/** Mirror rows for the movements an edit wrote (those not undone one by one already). */
async function mirrorRows(
	tx: Tx,
	s: Snapshot,
	movementIds: readonly string[],
	batchId: string,
): Promise<NewMovement[]> {
	const bookId = s.loaded.row.id;
	const originals = await tx.budgetMovement.findMany({
		where: { id: { in: [...movementIds] }, bookId },
		// The answer lists the rows in this order.
		orderBy: [{ createdAt: "asc" }, { id: "asc" }],
	});
	const reverted = new Set(
		(
			await tx.budgetMovement.findMany({
				where: { revertsId: { in: originals.map((o) => o.id) } },
				select: { revertsId: true },
			})
		).map((r) => r.revertsId),
	);
	return originals
		.filter((o) => !reverted.has(o.id))
		.map((o) => ({
			id: randomUUID(),
			// A month that has closed is not rewritten: the money goes back this month.
			month: Math.max(o.month, s.current),
			from: o.toEnvelopeId,
			to: o.fromEnvelopeId,
			minor: toMinor(o.amount.toString(), s.loaded.book.currency),
			kind: "UNDO" as const,
			batchId,
			revertsId: o.id,
		}));
}

/**
 * Envelope and group ids of a stored edit that the undo never writes into a
 * row. One that is gone is no reason to refuse: the envelope of a combine can
 * have been deleted by the undo of its creation.
 */
const LOOKED_UP: Readonly<Record<string, string>> = {
	"links[].to": "where a category went, for the record",
	"sources[]": "brought back in the person's book only",
	"groupMains[]": "given this envelope, in the person's book only",
	payoffFrom: "asked for where it is written, if a plan still takes it",
};

const ownEnvelopes = (s: Snapshot) =>
	new Set(s.loaded.row.envelopes.map((e) => e.id));

function refuseForeign(): never {
	throw new EnvelopeError("INVALID", "that change cannot be undone");
}

/**
 * Refuses an edit whose undo would write an envelope or a group that is not in
 * the person's book: a project's routing and an envelope's group take any that
 * exists, and the JSON can come back from a device. Which ids `before` holds
 * is for api-contract's protection/row-ids.ts to say; one that is not in
 * `LOOKED_UP` is written.
 */
async function requireOwnBefore(tx: Tx, s: Snapshot, before: unknown) {
	const written = idsIn("EnvelopeChange.before", before).filter(
		(n) => !Object.hasOwn(LOOKED_UP, n.path),
	);
	const of = (target: IdTarget) => [
		...new Set(
			written.filter((n) => n.targets.includes(target)).map((n) => n.id),
		),
	];
	const own = ownEnvelopes(s);
	const groups = of("EnvelopeGroup");
	const ownGroups = await tx.envelopeGroup.count({
		where: { bookId: s.loaded.row.id, id: { in: groups } },
	});
	if (ownGroups !== groups.length || of("Envelope").some((id) => !own.has(id)))
		refuseForeign();
}

/** What the undo of an edit that moved project routing does to closed months: see `routesKept`. */
const pastOf = (b: { routesKept?: true }) =>
	b.routesKept ? "kept" : "rewritten";

async function undoCreate(
	tx: Tx,
	userId: string,
	s: Snapshot,
	envelopeId: string,
	b: Before<"CREATE">,
	changeId: string,
) {
	const bookId = s.loaded.row.id;
	const rows = await mirrorRows(tx, s, b.movementIds, changeId);
	const other = await tx.budgetMovement.count({
		where: {
			bookId,
			OR: [{ fromEnvelopeId: envelopeId }, { toEnvelopeId: envelopeId }],
			id: { notIn: b.movementIds },
			kind: { not: "UNDO" },
			// Rows an undo already took back are not history that blocks this one.
			undoneBy: { none: {} },
		},
	});
	if (other > 0)
		throw new EnvelopeError(
			"INVALID",
			"it has money history now: archive it instead",
		);
	await restoreLinks(tx, userId, bookId, b.links);
	// The ledger is append-only and its rows keep their envelope: one that ever had a row is archived.
	const everUsed = await tx.budgetMovement.count({
		where: {
			bookId,
			OR: [{ fromEnvelopeId: envelopeId }, { toEnvelopeId: envelopeId }],
		},
	});
	if (everUsed === 0) {
		try {
			await tx.envelope.delete({ where: { id: envelopeId } });
		} catch (error) {
			if ((error as { code?: string }).code === "P2003")
				throw new EnvelopeError("INVALID", "something uses it now");
			throw error;
		}
	} else
		await tx.envelope.update({
			where: { id: envelopeId },
			data: { archivedAt: new Date() },
		});
	return rows;
}

async function undoUpdate(
	tx: Tx,
	userId: string,
	s: Snapshot,
	envelopeId: string,
	name: string | null,
	b: Before<"UPDATE">,
	changeId: string,
) {
	await restoreLinks(tx, userId, s.loaded.row.id, b.links);
	await tx.envelope.update({
		where: { id: envelopeId },
		data: {
			// The name goes back as a rename: the version moves in this statement (the trigger does not read the name).
			...(name !== null ? { name, version: { increment: 1 } } : {}),
			...(b.groupId ? { groupId: b.groupId.from } : {}),
			...(b.sortOrder !== null ? { sortOrder: b.sortOrder } : {}),
		},
	});
	return mirrorRows(tx, s, b.movementIds, changeId);
}

async function undoArchive(
	tx: Tx,
	userId: string,
	s: Snapshot,
	envelopeId: string,
	b: Before<"ARCHIVE">,
	changeId: string,
) {
	await tx.envelope.update({
		where: { id: envelopeId },
		data: { archivedAt: null },
	});
	await restoreLinks(tx, userId, s.loaded.row.id, b.links);
	await changeRoutes(
		tx,
		userId,
		[{ members: b.routes, routing: "ENVELOPE", envelopeId }],
		pastOf(b),
	);
	await tx.envelopeGroup.updateMany({
		where: { id: { in: b.groupMains }, bookId: s.loaded.row.id },
		data: { mainEnvelopeId: envelopeId },
	});
	return mirrorRows(tx, s, b.movementIds, changeId);
}

async function undoMerge(
	tx: Tx,
	userId: string,
	s: Snapshot,
	intoId: string,
	name: string | null,
	b: Before<"MERGE">,
	changeId: string,
) {
	const bookId = s.loaded.row.id;
	await tx.envelope.updateMany({
		where: { id: { in: b.sources }, bookId },
		data: { archivedAt: null },
	});
	await restoreLinks(tx, userId, bookId, b.links);
	for (const r of b.rules)
		await tx.incomeRule.update({
			where: { id: r.id },
			data: { envelopeId: r.from },
		});
	await changeRoutes(
		tx,
		userId,
		b.routes.map((r) => ({
			members: [r.id],
			routing: "ENVELOPE",
			envelopeId: r.from,
		})),
		pastOf(b),
	);
	for (const w of b.sweeps)
		await tx.envelope.update({
			where: { id: w.envelopeId },
			data: { leftoverSweepToId: w.from, leftoverRule: w.rule },
		});
	for (const g of b.groupMains)
		await tx.envelopeGroup.update({
			where: { id: g.groupId },
			data: { mainEnvelopeId: g.from },
		});
	const plan = { bookId, envelopeId: intoId };
	if (b.payoffFrom && (await tx.payoffPlan.count({ where: plan })) > 0) {
		if (!ownEnvelopes(s).has(b.payoffFrom)) refuseForeign();
		await tx.payoffPlan.updateMany({
			where: plan,
			data: { envelopeId: b.payoffFrom },
		});
	}
	// The name goes back in the target's own statement, so the stayer's version moves once (a rename is an increment, which the trigger does not double).
	await restoreTarget(
		tx,
		intoId,
		b,
		name !== null ? { name, version: { increment: 1 } } : {},
	);
	return mirrorRows(tx, s, b.movementIds, changeId);
}

/** The starting balance row goes, and the answer is open again. */
async function undoStartingMoney(
	tx: Tx,
	userId: string,
	bookId: string,
	b: Before<"CONFIRM_STARTING_MONEY">,
) {
	await tx.budgetBook.update({
		where: { id: bookId },
		data: { startingBalanceExpenseId: null, startingMoneyConfirmedAt: null },
	});
	// Already gone is as it should be.
	if (b.expenseId)
		await tx.expense.deleteMany({ where: { id: b.expenseId, userId } });
	if (b.adjustmentId) await removeAdjustment(tx, userId, b.adjustmentId);
	forgetMonthViews(tx);
}

export async function undoChange(
	tx: Tx,
	userId: string,
	input: UndoChangeInput,
	now: Date,
): Promise<UndoChangeResult> {
	// Finished months close first: an undo restores kinds, rules and links the months before it closed under (B7).
	const s = await begin(tx, userId, now);
	const bookId = s.loaded.row.id;
	const row = await loadChange(tx, bookId, input.id);
	const affected = [row.envelopeId ?? ""];
	if (row.kind === "MERGE")
		affected.push(...parseBefore("MERGE", row.before).sources);
	if (await newerChanges(tx, bookId, row, affected))
		throw new EnvelopeError(
			"UNDO_NEWER_FIRST",
			"undo the newer change to this envelope first",
		);
	const envelopeId = row.envelopeId;
	// Writes that log no change (a style switch, a Limits edit, a debt's terms) still move the version: a caller that names the version it read is refused, never written over. Only the kinds a device undoes are guarded.
	if (envelopeId && (row.kind === "SET_TARGET" || row.kind === "UPDATE"))
		await assertEnvelopeVersion(tx, envelopeId, input.expectedVersion);
	const need = () => {
		if (!envelopeId) throw new EnvelopeError("INVALID", "no envelope to undo");
		// Gone since: a protected phone may take it out with the undo of a Keep.
		if (!ownEnvelopes(s).has(envelopeId))
			throw new EnvelopeError("NOT_FOUND", "no such envelope");
		return envelopeId;
	};
	await requireOwnBefore(tx, s, row.before);
	let rows: NewMovement[] = [];
	switch (row.kind) {
		case "SET_TARGET":
			await restoreTarget(tx, need(), parseBefore("SET_TARGET", row.before));
			break;
		case "CREATE":
			rows = await undoCreate(
				tx,
				userId,
				s,
				need(),
				parseBefore("CREATE", row.before),
				row.id,
			);
			break;
		case "UPDATE":
			rows = await undoUpdate(
				tx,
				userId,
				s,
				need(),
				row.previousName,
				parseBefore("UPDATE", row.before),
				row.id,
			);
			break;
		case "MERGE":
			rows = await undoMerge(
				tx,
				userId,
				s,
				need(),
				row.previousName,
				parseBefore("MERGE", row.before),
				row.id,
			);
			break;
		case "ARCHIVE":
			rows = await undoArchive(
				tx,
				userId,
				s,
				need(),
				parseBefore("ARCHIVE", row.before),
				row.id,
			);
			break;
		case "CONFIRM_STARTING_MONEY":
			await undoStartingMoney(
				tx,
				userId,
				bookId,
				parseBefore("CONFIRM_STARTING_MONEY", row.before),
			);
			break;
	}
	await tx.envelopeChange.update({
		where: { id: row.id },
		data: { undoneAt: now },
	});
	forgetMonthViews(tx);
	const done = await writeAndList(tx, {
		userId,
		now,
		before: s,
		rows,
		touched: rows.flatMap((r) => [r.from, r.to].flatMap((x) => (x ? [x] : []))),
	});
	return {
		...done.moved,
		envelopes: done.left,
		changeId: row.id,
		kind: row.kind,
		envelopeId,
		version: envelopeId ? await versionOf(tx, envelopeId) : null,
	};
}
