/**
 * What closed months keep of the projects in them (B7): each close says where
 * every project with a share of yours in it counted, so changing a project's
 * setting later moves open months only. The rule is the domain's
 * (closed-projects.ts); here is the one writer.
 *
 * Closes made before this, and a project whose first cost came into a month
 * that had closed, are filled in with the setting as it still is: with the
 * first read (month-close.service.ts) and before every change of a setting
 * (project-routes.ts). What a close already says is never written over, so no
 * figure moves with it.
 *
 * It reads no text. Whoever removes somebody from a project fills in that
 * person's closes, and has no key to their names.
 */
import {
	type ProjectRoutes,
	projectsByMonth,
} from "@retrospend/domain/envelope/closed-projects";
import { budgetMonthOf, isoDateIn } from "@retrospend/domain/envelope/months";
import type { MonthKey } from "@retrospend/domain/envelope/types";
import type { MonthCloseSummary } from "~/lib/schemas/envelope";
import type { Prisma } from "~prisma";
import { lockBook } from "./movement-state";

type Tx = Prisma.TransactionClient;

/** Where each project with a share in `month` counts: what a close of it stores. */
export type ProjectsAt = (month: MonthKey) => ProjectRoutes;

const closesOf = (tx: Tx, bookId: string) =>
	tx.monthClose.findMany({
		where: { bookId },
		select: { id: true, month: true, summary: true },
	});

/** A close that is gone by now is passed over: its person may be turning protection on. */
const store = (
	tx: Tx,
	close: { id: string; summary: unknown },
	projects: ProjectRoutes,
) =>
	tx.monthClose.updateMany({
		where: { id: close.id },
		data: { summary: { ...(close.summary as MonthCloseSummary), projects } },
	});

/**
 * Fills in the closes of the person's book under its lock, and answers what a
 * month that closes now stores. Null without a book.
 */
export async function fillClosedProjects(
	tx: Tx,
	userId: string,
): Promise<{ at: ProjectsAt; hasCloses: boolean } | null> {
	const book = await tx.budgetBook.findFirst({
		where: { createdById: userId, isPersonal: true },
		select: {
			id: true,
			timeZone: true,
			periods: { select: { fromMonth: true, startDay: true } },
		},
	});
	if (!book) return null;
	await lockBook(tx, book.id);
	const own = { participantType: "user" as const, participantId: userId };
	const routes = await tx.projectParticipant.findMany({
		where: own,
		select: { projectId: true, budgetRouting: true, budgetEnvelopeId: true },
	});
	// Whatever its answer: a share accepted later counts where its project did.
	const shares = await tx.splitParticipant.findMany({
		where: { ...own, transaction: { projectId: { not: null } } },
		select: { transaction: { select: { projectId: true, date: true } } },
	});
	const today = projectsByMonth(
		routes,
		shares.map(({ transaction: t }) => ({
			month: budgetMonthOf(isoDateIn(t.date, book.timeZone), book.periods),
			projectId: t.projectId as string,
		})),
	);
	const closes = await closesOf(tx, book.id);
	const at = new Map(today);
	for (const close of closes) {
		const summary = close.summary as MonthCloseSummary;
		const projects = { ...today.get(close.month), ...summary.projects };
		at.set(close.month, projects);
		const isWhole =
			summary.projects !== undefined &&
			Object.keys(projects).every((id) =>
				Object.hasOwn(summary.projects as object, id),
			);
		if (!isWhole) await store(tx, close, projects);
	}
	return { at: (month) => at.get(month) ?? {}, hasCloses: closes.length > 0 };
}

/**
 * Makes every close that names one of `projects` say what is given for it.
 * Only for the undo of a change from before closes kept this, which had moved
 * them; the caller holds the lock (fillClosedProjects). True when one changed.
 */
export async function rewriteClosedProjects(
	tx: Tx,
	userId: string,
	projects: ReadonlyMap<string, string | null>,
): Promise<boolean> {
	const book = await tx.budgetBook.findFirst({
		where: { createdById: userId, isPersonal: true },
		select: { id: true },
	});
	if (!book) return false;
	let changed = false;
	for (const close of await closesOf(tx, book.id)) {
		const kept = (close.summary as MonthCloseSummary).projects ?? {};
		const now = Object.fromEntries(
			Object.entries(kept).map(([id, envelope]) => [
				id,
				projects.has(id) ? (projects.get(id) ?? null) : envelope,
			]),
		);
		if (Object.keys(kept).every((id) => kept[id] === now[id])) continue;
		await store(tx, close, now);
		changed = true;
	}
	return changed;
}
