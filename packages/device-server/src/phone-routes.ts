/**
 * What the router asks of the phone's rows beside the contract: the person's
 * own links on shared rows, which the server never sees. `setLinks` is an
 * action like any other (stored, replayed, sealed); `links` reads them back.
 * `projects` and `keepProjects` are for a project somebody took the person off.
 * And the export, which the server only makes for accounts it can read.
 */
import { deviceAccess, put } from "@retrospend/device-db";
import { categoryTone } from "@retrospend/domain/category-tone";
import * as z from "zod";
import { problem } from "~/server/api/v1/errors";
import type { V1User } from "~/server/api/v1/middleware";
import { userTransaction } from "~/server/db-tx";
import {
	isOwnCategory,
	ownCategoryWhere,
} from "~/server/services/category/own";
import { findPersonalBook } from "~/server/services/envelope/inputs";
import { keepGoneProjects } from "~/server/services/envelope/project-routes";
import { exportAccountZip } from "~/server/services/export/account-zip";
import type { Category, Prisma } from "~prisma";
import type { LinksInput, OwnCategory, OwnLinks, SetLinks } from "./links";

type Tx = Prisma.TransactionClient;

const setLinksSchema = z.union([
	z.object({
		expense: z.object({
			id: z.string(),
			categoryId: z.string().nullable(),
		}),
	}),
	z.object({
		forgive: z.object({
			paymentId: z.string(),
			envelopeId: z.string().nullable(),
		}),
	}),
]) satisfies z.ZodType<SetLinks>;

/** The category a shared expense is filed under, for the person alone: any of their own. */
async function linkExpense(
	tx: Tx,
	userId: string,
	{ id, categoryId }: Extract<SetLinks, { expense: unknown }>["expense"],
) {
	const row = await tx.sharedTransaction.findUnique({ where: { id } });
	if (!row) throw problem("not_found");
	if (categoryId && !(await isOwnCategory(tx, userId, categoryId)))
		throw problem("not_found", "No such category");
	// Not `update`, which stamps the row: nobody else sees this change, and a
	// row with another time than the server's counts as behind (previewHere).
	deviceAccess(tx).write((view) => {
		const stored = view.table("SharedTransaction").rows.get(id);
		if (stored)
			view.statement(() =>
				put(view, "SharedTransaction", stored, { categoryId }),
			);
	});
}

/** The envelope a balance the person let go is charged to. */
async function linkForgive(
	tx: Tx,
	userId: string,
	{ paymentId, envelopeId }: Extract<SetLinks, { forgive: unknown }>["forgive"],
) {
	if (envelopeId) {
		const book = await findPersonalBook(tx, userId);
		const envelope = book?.envelopes.find((e) => e.id === envelopeId);
		if (!envelope || envelope.archivedAt)
			throw problem("not_found", "No such envelope");
	}
	const { count } = await tx.settlement.updateMany({
		where: { paymentGroupId: paymentId, kind: "FORGIVE" },
		data: { forgiveEnvelopeId: envelopeId },
	});
	if (count === 0) throw problem("not_found");
}

async function setLinks({ db, principal }: V1User, input: unknown) {
	const given = setLinksSchema.parse(input);
	await userTransaction(db, principal.userId, (tx) =>
		"expense" in given
			? linkExpense(tx, principal.userId, given.expense)
			: linkForgive(tx, principal.userId, given.forgive),
	);
	return { ok: true };
}

const shownCategory = ({ id, name, icon, color }: Category): OwnCategory => ({
	id,
	name,
	icon,
	color,
	tone: categoryTone(color),
});

async function links(
	{ db, principal }: V1User,
	{ expenseIds = [], projectId, waiting = {} }: LinksInput,
): Promise<OwnLinks> {
	const { userId } = principal;
	const expenses = await db.sharedTransaction.findMany({
		where: { id: { in: [...expenseIds] } },
		include: { category: true },
	});
	const own = await db.category.findMany({
		where: ownCategoryWhere(
			userId,
			Object.values(waiting).filter((id) => id !== null),
		),
	});
	const member = projectId
		? await db.projectParticipant.findFirst({
				where: { projectId, participantType: "user", participantId: userId },
			})
		: null;
	const categoryOf = (id: string) =>
		Object.hasOwn(waiting, id)
			? own.find((category) => category.id === waiting[id])
			: expenses.find((expense) => expense.id === id)?.category;
	return {
		categories: Object.fromEntries(
			expenseIds.flatMap((id) => {
				const category = categoryOf(id);
				return category?.userId === userId
					? [[id, shownCategory(category)]]
					: [];
			}),
		),
		excludeFromAnalytics: member?.excludeFromAnalytics ?? false,
	};
}

const projectsSchema = z.object({
	projects: z.array(
		z.object({
			projectId: z.string(),
			budgetRouting: z.enum(["CATEGORY", "ENVELOPE", "NOT_IN_BUDGET"]),
			budgetEnvelopeId: z.string().nullable(),
		}),
	),
});

/** Where each project the person is on counts in their budget. */
async function projects({ db, principal }: V1User) {
	return projectsSchema.parse({
		projects: await db.projectParticipant.findMany({
			where: { participantType: "user", participantId: principal.userId },
			orderBy: { projectId: "asc" },
		}),
	});
}

/** Finished months keep where these projects counted, which the person is not on any more. */
async function keepProjects({ db, principal }: V1User, input: unknown) {
	const { projects: gone } = projectsSchema.parse(input);
	await userTransaction(db, principal.userId, (tx) =>
		keepGoneProjects(tx, principal.userId, gone, new Date()),
	);
	return { ok: true };
}

const RECORDS_FILE = "records.json";
/** Two tables of the server's export that stay in plain sight there, and no phone holds: its copy has no file for them. */
const NOT_HERE = { findMany: async () => [] };
const ON_SERVER: Readonly<Record<string, unknown>> = {
	inviteCode: NOT_HERE,
	notificationPreference: NOT_HERE,
};

/**
 * Everything the phone holds of the account as a zip of CSV files, made by the
 * server's own export. It writes nothing. `records`: the rows as the phone keeps
 * them, for an account that lost some, whose files may leave out what belonged
 * to a lost one.
 */
async function exportZip(
	{ db, principal, timeZone }: V1User,
	input?: { records?: string },
) {
	const { bytes, filename } = await exportAccountZip(
		new Proxy(db, {
			get: (rows, key) => ON_SERVER[key as string] ?? Reflect.get(rows, key),
		}),
		principal.userId,
		timeZone,
		input?.records === undefined ? {} : { [RECORDS_FILE]: input.records },
	);
	return { filename, base64: bytes.toString("base64") };
}

/** By route name. Only the router and the app itself make these; no contract route has one of these names. */
export const phoneRoutes: Readonly<
	Record<string, (user: V1User, input: never) => Promise<unknown>>
> = {
	"phone.setLinks": setLinks,
	"phone.links": links,
	"phone.projects": projects,
	"phone.keepProjects": keepProjects,
	"phone.export": exportZip,
};
