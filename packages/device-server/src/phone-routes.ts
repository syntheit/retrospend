/**
 * What the router asks of the phone's rows beside the contract: the person's
 * own links on shared rows, which the server never sees. `setLinks` is an
 * action like any other (stored, replayed, sealed); `links` reads them back.
 * And the export, which the server only makes for accounts it can read.
 */
import { categoryTone } from "@retrospend/domain/category-tone";
import * as z from "zod";
import { problem } from "~/server/api/v1/errors";
import type { V1User } from "~/server/api/v1/middleware";
import { userTransaction } from "~/server/db-tx";
import { isOwnCategory } from "~/server/services/category/own";
import { findPersonalBook } from "~/server/services/envelope/inputs";
import { exportAccountZip } from "~/server/services/export/account-zip";
import { Prisma } from "~prisma";
import type { LinksInput, OwnLinks, SetLinks } from "./links";

type Tx = Prisma.TransactionClient;

const setLinksSchema = z.union([
	z.object({
		expense: z.object({
			id: z.string(),
			categoryId: z.string().nullable(),
			ifSaved: z
				.object({
					description: z.string(),
					amount: z.string(),
					currency: z.string(),
				})
				.optional(),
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
	{
		id,
		categoryId,
		ifSaved,
	}: Extract<SetLinks, { expense: unknown }>["expense"],
) {
	const row = await tx.sharedTransaction.findUnique({ where: { id } });
	const isSaved =
		!ifSaved ||
		(row?.description === ifSaved.description &&
			row.currency === ifSaved.currency &&
			row.amount.equals(new Prisma.Decimal(ifSaved.amount)));
	if (!row || !isSaved) throw problem("not_found");
	if (categoryId && !(await isOwnCategory(tx, userId, categoryId)))
		throw problem("not_found", "No such category");
	await tx.sharedTransaction.update({
		where: { id },
		// The server's own time stays: nobody else sees this change.
		data: { categoryId, updatedAt: row.updatedAt },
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

async function links(
	{ db, principal }: V1User,
	{ expenseIds = [], projectId }: LinksInput,
): Promise<OwnLinks> {
	const { userId } = principal;
	const expenses = await db.sharedTransaction.findMany({
		where: { id: { in: [...expenseIds] } },
		include: { category: true },
	});
	const member = projectId
		? await db.projectParticipant.findFirst({
				where: { projectId, participantType: "user", participantId: userId },
			})
		: null;
	return {
		categories: Object.fromEntries(
			expenses.flatMap(({ id, category }) =>
				category?.userId === userId
					? [
							[
								id,
								{
									id: category.id,
									name: category.name,
									icon: category.icon,
									color: category.color,
									tone: categoryTone(category.color),
								},
							],
						]
					: [],
			),
		),
		excludeFromAnalytics: member?.excludeFromAnalytics ?? false,
	};
}

/** Two tables of the server's export that stay in plain sight there, and no phone holds: its copy has no file for them. */
const NOT_HERE = { findMany: async () => [] };
const ON_SERVER: Readonly<Record<string, unknown>> = {
	inviteCode: NOT_HERE,
	notificationPreference: NOT_HERE,
};

/** Everything the phone holds of the account as a zip of CSV files, made by the server's own export. It writes nothing. */
async function exportZip({ db, principal, timeZone }: V1User) {
	const { bytes, filename } = await exportAccountZip(
		new Proxy(db, {
			get: (rows, key) => ON_SERVER[key as string] ?? Reflect.get(rows, key),
		}),
		principal.userId,
		timeZone,
	);
	return { filename, base64: bytes.toString("base64") };
}

/** By route name. Only the router and the app itself make these; no contract route has one of these names. */
export const phoneRoutes: Readonly<
	Record<string, (user: V1User, input: never) => Promise<unknown>>
> = {
	"phone.setLinks": setLinks,
	"phone.links": links,
	"phone.export": exportZip,
};
