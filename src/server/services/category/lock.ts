/**
 * The category row, locked for the rest of the transaction: no row can be
 * filed under it, taken from it, renamed or deleted by another writer until
 * this transaction ends. The one lock every category mutation takes (merge,
 * the edit, the undo of a create) before it reads or counts anything.
 */
import { CATEGORY_NOT_FOUND } from "@retrospend/domain/expense-write/refusals";
import { TRPCError } from "@trpc/server";
import { lockRows } from "~/server/db.sql";
import type { Prisma } from "~prisma";
import { ownCategoryWhere } from "./own";

export const categoryNotFound = () =>
	new TRPCError({ code: "NOT_FOUND", message: CATEGORY_NOT_FOUND });

/** The owner's row, `FOR UPDATE`; not the caller's or not there is "not found". */
export async function lockedCategory(
	tx: Prisma.TransactionClient,
	userId: string,
	id: string,
) {
	const [row] = await lockRows(tx, "Category", { by: "id", in: [id], userId });
	if (!row) throw categoryNotFound();
	return tx.category.findFirstOrThrow({ where: ownCategoryWhere(userId, id) });
}
