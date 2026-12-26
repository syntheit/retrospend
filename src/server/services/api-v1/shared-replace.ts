import type { updateSharedExpenseSchema } from "@retrospend/api-contract";
import { TRPCError } from "@trpc/server";
import type * as z from "zod";
import { problem } from "~/server/api/v1/errors";
import { guardedShared } from "~/server/services/entry/guarded.mutation";
import {
	type Deferred,
	type UpdatedShared,
	type UpdateSharedInput,
	updateSharedExpense,
} from "~/server/services/entry/shared.mutation";
import type { Caller } from "./caller";

type UpdateBody = z.infer<typeof updateSharedExpenseSchema>;

/**
 * Left out, the split keeps its people and its mode: a new mode needs the
 * shares it counts (amounts, percents or units), so it comes with splitWith.
 */
async function requireSplitForNewMode(
	tx: Pick<Caller["db"], "sharedTransaction">,
	body: UpdateBody,
) {
	if (body.splitWith) return;
	const row = await tx.sharedTransaction.findUnique({
		where: { id: body.id },
		select: { splitMode: true },
	});
	if (row && row.splitMode !== body.splitMode)
		throw new TRPCError({
			code: "BAD_REQUEST",
			message:
				"To change splitMode, send splitWith with each person's share in the new mode.",
		});
}

/**
 * A replace as v1 answers it. One that names the `updatedAt` its caller read
 * runs only while the expense still has it, and that is asked first: a mode
 * someone else changed is a newer expense, not a bad request.
 */
export const replacingShared = (body: UpdateBody) =>
	guardedShared<UpdateSharedInput & Deferred, UpdatedShared>(
		{
			...updateSharedExpense,
			run: async (tx, input, actor) => {
				await requireSplitForNewMode(tx, body);
				return updateSharedExpense.run(tx, input, actor);
			},
		},
		body.expectedUpdatedAt,
		() => problem("expense_changed", "This expense changed since you read it"),
	);
