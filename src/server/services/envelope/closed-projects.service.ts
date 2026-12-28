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
 * A finished month nobody has opened has no close yet. When somebody else takes
 * the person off a project, the book keeps where it counted in such months
 * (budget_book.leftProjects) until they close with it.
 *
 * It reads no text. Whoever removes somebody from a project fills in that
 * person's closes, and has no key to their names.
 */
import { addMonths } from "@retrospend/domain/envelope/calendar";
import {
	type LeftProjects,
	type ProjectRoutes,
	projectsByMonth,
	type RouteSetting,
	withLeftProjects,
} from "@retrospend/domain/envelope/closed-projects";
import {
	budgetMonthOf,
	isoDateIn,
	monthsFrom,
} from "@retrospend/domain/envelope/months";
import type { MonthKey } from "@retrospend/domain/envelope/types";
import { shareCounts } from "@retrospend/domain/share-status";
import type { MonthCloseSummary } from "~/lib/schemas/envelope";
import { holdAccount } from "~/server/db.sql";
import type { Prisma } from "~prisma";
import { leftProjectsOf, storeLeft } from "./close-rows";
import { lockBook } from "./movement-state";

type Tx = Prisma.TransactionClient;

/** Where each project with a share in `month` counts: what a close of it stores. */
export type ProjectsAt = (month: MonthKey) => ProjectRoutes;

const closesOf = (tx: Tx, bookId: string) =>
	tx.monthClose.findMany({
		where: { bookId },
		select: { id: true, month: true, summary: true },
	});

const store = (
	tx: Tx,
	close: { id: string; summary: unknown },
	projects: ProjectRoutes,
) =>
	tx.monthClose.update({
		where: { id: close.id },
		data: { summary: { ...(close.summary as MonthCloseSummary), projects } },
	});

/** A book whose closes all say where their projects counted, under its lock. */
export interface FilledBook {
	id: string;
	startMonth: MonthKey;
	/** The month an instant is in. */
	monthOf: (date: Date) => MonthKey;
	/** The month of a calendar date (@db.Date), which has no zone. */
	monthOfDay: (day: Date) => MonthKey;
	/** The months that have a close. */
	closed: ReadonlySet<MonthKey>;
	left: LeftProjects | null;
	/** What a month that closes now stores. */
	at: ProjectsAt;
}

const bookOf = (tx: Tx, userId: string) =>
	tx.budgetBook.findFirst({
		where: { createdById: userId, isPersonal: true },
		select: {
			id: true,
			startMonth: true,
			timeZone: true,
			leftProjects: true,
			periods: { select: { fromMonth: true, startDay: true } },
		},
	});

/**
 * Where the projects of each month count by the settings of today, for the
 * months with a share of theirs. A setting in `gone` goes before today's.
 */
async function routesToday(
	tx: Tx,
	userId: string,
	monthOf: FilledBook["monthOf"],
	gone: readonly RouteSetting[],
) {
	const own = { participantType: "user" as const, participantId: userId };
	const isGone = new Set(gone.map((r) => r.projectId));
	const here = await tx.projectParticipant.findMany({
		where: own,
		select: { projectId: true, budgetRouting: true, budgetEnvelopeId: true },
	});
	// Whatever its answer: a share accepted later counts where its project did.
	const shares = await tx.splitParticipant.findMany({
		where: { ...own, transaction: { projectId: { not: null } } },
		select: { transaction: { select: { projectId: true, date: true } } },
	});
	return projectsByMonth(
		[...here.filter((r) => !isGone.has(r.projectId)), ...gone],
		shares.map(({ transaction: t }) => ({
			month: monthOf(t.date),
			projectId: t.projectId as string,
		})),
	);
}

/**
 * Fills in the closes of the person's book under its lock. The account is held
 * before any close is written: a turn-on locks it and then the closes. Null
 * without a book, or when that turn-on took it from the server. `gone`: settings
 * of projects the person is not on any more, for a caller who knows them.
 */
export async function fillClosedProjects(
	tx: Tx,
	userId: string,
	gone: readonly RouteSetting[] = [],
): Promise<FilledBook | null> {
	const found = await bookOf(tx, userId);
	if (!found) return null;
	await holdAccount(tx, userId);
	await lockBook(tx, found.id);
	const book = await bookOf(tx, userId);
	if (!book) return null;
	const monthOf = (date: Date) =>
		budgetMonthOf(isoDateIn(date, book.timeZone), book.periods);
	const today = await routesToday(tx, userId, monthOf, gone);
	const left = leftProjectsOf(book.leftProjects).months ?? null;
	const closes = await closesOf(tx, book.id);
	const at = new Map(today);
	for (const [month, projects] of Object.entries(left ?? {}))
		at.set(Number(month), { ...today.get(Number(month)), ...projects });
	for (const close of closes) {
		const summary = close.summary as MonthCloseSummary;
		const projects = { ...at.get(close.month), ...summary.projects };
		at.set(close.month, projects);
		const isWhole =
			summary.projects !== undefined &&
			Object.keys(projects).every((id) =>
				Object.hasOwn(summary.projects as object, id),
			);
		if (!isWhole) await store(tx, close, projects);
	}
	return {
		id: book.id,
		startMonth: book.startMonth,
		monthOf,
		monthOfDay: (day) =>
			budgetMonthOf(day.toISOString().slice(0, 10), book.periods),
		closed: new Set(closes.map((c) => c.month)),
		left,
		at: (month) => at.get(month) ?? {},
	};
}

/**
 * Keeps where the projects count in finished months that have no close yet, for
 * a person who is taken off them: they close with it, whoever reads them first
 * and whenever. The current month and later ones count by category from then on.
 * "Not in budget" is a setting for all time and is not kept, as in a close.
 */
export async function keepInFinishedMonths(
	tx: Tx,
	book: FilledBook,
	projectIds: readonly string[],
	now: Date,
): Promise<void> {
	const lastFinished = addMonths(book.monthOf(now), -1);
	const open = monthsFrom(book.startMonth, lastFinished).filter(
		(month) => !book.closed.has(month),
	);
	const left = withLeftProjects(book.left, open, book.at, projectIds);
	if (left) await storeLeft(tx, book.id, { months: left });
}

/**
 * Whether a closed month of the book holds anything of these projects that the
 * budget counts: your share, somebody's share of a cost you paid, or a payment
 * between you and them. The caller holds the lock (fillClosedProjects).
 */
export async function isInClosedMonth(
	tx: Tx,
	userId: string,
	book: FilledBook,
	projectIds: readonly string[],
): Promise<boolean> {
	if (book.closed.size === 0 || projectIds.length === 0) return false;
	const projectId = { in: [...projectIds] };
	const me = { participantType: "user" as const, participantId: userId };
	const shares = await tx.splitParticipant.findMany({
		where: {
			transaction: { projectId },
			OR: [me, { transaction: { paidByType: "user", paidById: userId } }],
		},
		select: {
			verificationStatus: true,
			transaction: { select: { date: true, paidByType: true, paidById: true } },
		},
	});
	const payments = await tx.settlement.findMany({
		where: {
			projectId,
			status: { not: "REJECTED" },
			OR: [
				{ fromParticipantType: "user", fromParticipantId: userId },
				{ toParticipantType: "user", toParticipantId: userId },
			],
		},
		select: {
			settledAt: true,
			initiatedAt: true,
			payment: { select: { paidOn: true } },
		},
	});
	return (
		[
			...shares
				.filter(
					({ verificationStatus, transaction: t }) =>
						shareCounts(verificationStatus) ||
						// The cash left, whatever the other one says of it.
						(t.paidByType === "user" && t.paidById === userId),
				)
				.map((s) => s.transaction.date),
			...payments.flatMap((p) =>
				p.payment ? [] : [p.settledAt ?? p.initiatedAt],
			),
		]
			.map(book.monthOf)
			// A payment's day is a calendar date: as stored, in no zone.
			.concat(
				payments.flatMap((p) =>
					p.payment ? [book.monthOfDay(p.payment.paidOn)] : [],
				),
			)
			.some((month) => book.closed.has(month))
	);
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
