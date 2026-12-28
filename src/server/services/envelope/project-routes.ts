/**
 * The one writer of where a person's shares in a project count ("Count my
 * share in", D31): setting it, archiving or combining the envelope it names,
 * and the undo of each. A change moves open months only (B7): before it is
 * written, every close keeps where the project counted in it
 * (closed-projects.service.ts). project-routes.test.ts refuses a write of the
 * setting anywhere else.
 *
 * "Not in budget" is not a place but a setting for all time, so turning it on
 * or off moves the closed months that hold something of the project too, and the
 * answer says so.
 *
 * Leaving a project ends the setting with the membership, so it keeps the
 * closes the same way (`keepClosesOf`).
 */
import type { RouteSetting } from "@retrospend/domain/envelope/closed-projects";
import type { z } from "zod";
import type { closedMonthsSchema } from "~/lib/schemas/envelope";
import { setRlsUser } from "~/server/db.sql";
import type { Prisma } from "~prisma";
import {
	fillClosedProjects,
	isInClosedMonth,
	keepInFinishedMonths,
	rewriteClosedProjects,
} from "./closed-projects.service";
import { ensureMonthsClosed } from "./month-close.service";
import { forgetMonthViews } from "./month-read";
import { lockBook } from "./movement-state";

type Tx = Prisma.TransactionClient;

/** Whether a change of a setting left the closed months as they were. */
export type ClosedMonths = z.infer<typeof closedMonthsSchema>;

export interface RouteChange {
	/** The memberships it is for; only the person's own are written. */
	members: readonly string[];
	routing: "CATEGORY" | "ENVELOPE" | "NOT_IN_BUDGET";
	envelopeId: string | null;
}

/** The person's own memberships among these: an organizer may write everyone's, and the ids can be stored JSON. */
const ownMemberships = (userId: string, ids: readonly string[]) => ({
	id: { in: [...ids] },
	participantType: "user" as const,
	participantId: userId,
});

/**
 * Finished months close with the setting they had, then the book is locked: a
 * setting read after this is the one the change replaces. Works without a book,
 * and leaves the funding of a new Limits month to the first read of it.
 */
export async function beforeRouteChange(
	tx: Tx,
	userId: string,
	now: Date,
): Promise<void> {
	await ensureMonthsClosed(tx, userId, now, { funding: false });
	const book = await tx.budgetBook.findFirst({
		where: { createdById: userId, isPersonal: true },
		select: { id: true },
	});
	if (book) await lockBook(tx, book.id);
}

/**
 * Writes the settings. `past: "rewritten"` is for the undo of a change made
 * before closes kept the setting: that one moved closed months, so its undo
 * moves them back.
 */
export async function changeRoutes(
	tx: Tx,
	userId: string,
	changes: readonly RouteChange[],
	past: "kept" | "rewritten" = "kept",
): Promise<ClosedMonths> {
	const book = await fillClosedProjects(tx, userId);
	const moved = new Map<string, string | null>();
	/** Taken out of the budget or back in, which is for all time. */
	const ofAllTime: string[] = [];
	for (const c of changes) {
		const where = ownMemberships(userId, c.members);
		const members = await tx.projectParticipant.findMany({
			where,
			select: { projectId: true, budgetRouting: true },
		});
		for (const m of members) {
			if (c.routing !== "NOT_IN_BUDGET") moved.set(m.projectId, c.envelopeId);
			if (
				m.budgetRouting !== c.routing &&
				[m.budgetRouting, c.routing].includes("NOT_IN_BUDGET")
			)
				ofAllTime.push(m.projectId);
		}
		await tx.projectParticipant.updateMany({
			where,
			data: { budgetRouting: c.routing, budgetEnvelopeId: c.envelopeId },
		});
	}
	const rewritten =
		past === "rewritten" && (await rewriteClosedProjects(tx, userId, moved));
	forgetMonthViews(tx);
	const isMoved =
		rewritten ||
		(book !== null && (await isInClosedMonth(tx, userId, book, ofAllTime)));
	return isMoved ? "changed" : "kept";
}

/**
 * Before `userId` leaves `projectId` or is taken off it by `actorId`: their
 * finished months keep where it counted. Your own leaving closes them first.
 * Someone else's removal closes nothing, since it has no keys to that person's
 * text: it runs as them, fills in the closes there are and keeps the setting for
 * the months that have none. Of a person with protection on, the server has
 * neither a budget nor a setting: their phone does it (keepGoneProjects).
 */
export async function keepClosesOf(
	tx: Tx,
	actorId: string,
	userId: string,
	projectId: string,
	now: Date,
): Promise<void> {
	if (userId === actorId) await beforeRouteChange(tx, userId, now);
	else await setRlsUser(tx, userId);
	const book = await fillClosedProjects(tx, userId);
	if (book) await keepInFinishedMonths(tx, book, [projectId], now);
	if (userId !== actorId) await setRlsUser(tx, actorId);
}

/**
 * What keepClosesOf does, on the phone of a person with protection on: it learns
 * from its next sync that they are off a project, and `gone` is what it saw of
 * it before (device-account/due-work.ts). Runs before the finished months close.
 * A month that ended between the removal and that sync is kept too: the phone
 * does not know the day.
 */
export async function keepGoneProjects(
	tx: Tx,
	userId: string,
	gone: readonly RouteSetting[],
	now: Date,
): Promise<void> {
	// All at once: a fill-in that knows one of them would keep the others by category.
	const book = await fillClosedProjects(tx, userId, gone);
	if (!book) return;
	const ids = gone.map((g) => g.projectId);
	await keepInFinishedMonths(tx, book, ids, now);
	forgetMonthViews(tx);
}
