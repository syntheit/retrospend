/**
 * stash-categories.sql.ts on a phone. The stash and every category in it are
 * the person's own and stay on the phone, so they are kept in the stash's own
 * body, and go with it.
 */
import type { Prisma } from "~prisma";
import type * as sql from "./stash-categories.sql";

const FIELD = "stashCategories";

type Body = Prisma.JsonObject & { [FIELD]?: sql.FiledRow[] };
const bodyOf = async (tx: Prisma.TransactionClient, id: string) =>
	(
		await tx.idempotencyKey.findUniqueOrThrow({
			where: { id },
			select: { responseBody: true },
		})
	).responseBody as Body | null;

export const keepStashCategories: typeof sql.keepStashCategories = async (
	tx,
	{ id },
	rows,
) => {
	if (rows.length === 0) return;
	const kept = { ...(await bodyOf(tx, id)), [FIELD]: rows };
	await tx.idempotencyKey.update({
		where: { id },
		data: { responseBody: kept as unknown as Prisma.InputJsonValue },
	});
};

export const stashCategoriesOf: typeof sql.stashCategoriesOf = async (
	tx,
	stashId,
) => (await bodyOf(tx, stashId))?.[FIELD] ?? [];
