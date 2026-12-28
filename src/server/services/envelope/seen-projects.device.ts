/**
 * seen-projects.sql.ts on a phone. The server takes a membership away, and the
 * phone finds it missing after a sync. The setting went with it, so the book,
 * which every phone of the person shares, says where each membership counted
 * when one of them looked last or changed it. By membership and not by project:
 * who is put back on a project is on it with another one.
 */
import { deviceAccess, put } from "@retrospend/device-db";
import { leftProjectsOf, type StoredLeft, withLeft } from "./close-rows";
import type * as sql from "./seen-projects.sql";

type Tx = Parameters<typeof sql.seeProjects>[0];

const seenIn = async (tx: Tx, bookId: string) => {
	const book = await tx.budgetBook.findUnique({
		where: { id: bookId },
		select: { leftProjects: true },
	});
	return leftProjectsOf(book?.leftProjects).seen ?? {};
};

const membershipsOf = (tx: Tx, userId: string) =>
	tx.projectParticipant.findMany({
		where: { participantType: "user", participantId: userId },
		select: { id: true, projectId: true, budgetEnvelopeId: true },
		orderBy: { id: "asc" },
	});

export const goneProjects: typeof sql.goneProjects = async (
	tx,
	userId,
	bookId,
) => {
	const isOn = new Set((await membershipsOf(tx, userId)).map((m) => m.id));
	return Object.entries(await seenIn(tx, bookId))
		.filter(([membership]) => !isOn.has(membership))
		.map(([, { projectId, envelopeId }]) => ({
			projectId,
			budgetRouting: "ENVELOPE",
			budgetEnvelopeId: envelopeId,
		}));
};

/** Only the ones in an envelope: a project that is not noted counted by category. */
export const seeProjects: typeof sql.seeProjects = async (
	tx,
	userId,
	bookId,
) => {
	const seen: NonNullable<StoredLeft["seen"]> = {};
	for (const m of await membershipsOf(tx, userId))
		if (m.budgetEnvelopeId)
			seen[m.id] = { projectId: m.projectId, envelopeId: m.budgetEnvelopeId };
	const before = await seenIn(tx, bookId);
	const isSame =
		Object.keys(before).length === Object.keys(seen).length &&
		Object.entries(seen).every(
			([id, now]) =>
				before[id]?.projectId === now.projectId &&
				before[id]?.envelopeId === now.envelopeId,
		);
	if (isSame) return;
	// Not `update`, which stamps the book: a note of the phone's is no edit of it.
	deviceAccess(tx).write((view) => {
		const book = view.table("BudgetBook").rows.get(bookId);
		if (book)
			view.statement(() =>
				put(view, "BudgetBook", book, {
					leftProjects: withLeft(book.leftProjects, { seen }),
				}),
			);
	});
};
