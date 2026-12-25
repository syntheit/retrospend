/**
 * Whether a budget movement the phone keeps after a restore may go in now. It
 * goes in as a row, not through its route, so the check of the route's own
 * service is asked first, over the rows as they are.
 */
import {
	EnvelopeCapError,
	EnvelopeError,
} from "@retrospend/domain/envelope/errors";
import { toMinor } from "@retrospend/domain/envelope/units";
import * as z from "zod";
import { userTransaction } from "~/server/db-tx";
import { budgetCurrencyIn } from "~/server/services/api-v1/budget/amounts";
import { checkMove } from "~/server/services/envelope/movement.service";
import { db } from "./stubs/db";
import type { Outcome } from "./types";

const movementSchema = z.object({
	id: z.string(),
	month: z.number(),
	fromEnvelopeId: z.string().nullable(),
	toEnvelopeId: z.string().nullable(),
	amount: z.string(),
	kind: z.enum(["MOVE", "COVER", "UNASSIGN"]),
});

export async function checkKeptMove(
	userId: string,
	row: unknown,
): Promise<Outcome> {
	const { amount, fromEnvelopeId, toEnvelopeId, ...rest } =
		movementSchema.parse(row);
	try {
		await userTransaction(db, userId, async (tx) =>
			checkMove(
				tx,
				userId,
				{
					...rest,
					from: fromEnvelopeId,
					to: toEnvelopeId,
					amountMinor: toMinor(amount, await budgetCurrencyIn(tx, userId)),
				},
				new Date(),
			),
		);
		return { ok: true, value: {} };
	} catch (error) {
		if (!(error instanceof EnvelopeError)) throw error;
		const code =
			error instanceof EnvelopeCapError
				? "not_enough_left"
				: error.code.toLowerCase();
		return { ok: false, error: { code, status: 409 } };
	}
}
