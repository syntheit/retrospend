/** Results and inputs of setup, splits and close writes. The web re-exports the outputs; the inputs it writes itself are kept equal by a test. */
import * as z from "zod";
import { currencyCodeSchema, moneySchema } from "../common/money";
import { idSchema } from "../core";
import {
	clientIdSchema,
	isoDateSchema,
	monthKeySchema,
	positiveAmount,
	setupStyleSchema,
} from "./basics";
import {
	participantRefSchema,
	projectBudgetRoutingSchema,
	shareCategorySourceSchema,
} from "./close-owed";

export const setupResultSchema = z.object({
	bookId: idSchema,
	/**
	 * What you and each person owe each other as the budget starts, per
	 * person and currency, never netted (owner 2026-10-23): part of the
	 * starting position. Positive: they owe you (counts when it arrives);
	 * negative: you owe them (leaves To assign when you pay).
	 */
	openBalances: z.array(
		z.object({ participant: participantRefSchema, amount: moneySchema }),
	),
	/**
	 * What the plan costs a month against what you start with (the stop when
	 * it costs more than you have). Null for a style that funds itself
	 * (Limits asks for no money now).
	 */
	plan: z
		.object({
			cost: moneySchema,
			available: moneySchema,
			/** max(0, cost - available): what the plan costs beyond what you have. */
			short: moneySchema,
		})
		.nullable(),
	/** The first pay on or after today from the pay step; null when pay varies or was not asked. */
	nextPay: isoDateSchema.nullable(),
	/** Pay off debt: where the saved plan leads, from the same write. Null for any other style. */
	payoff: z
		.object({
			debtFreeMonth: monthKeySchema.nullable(),
			totalInterest: moneySchema,
			/** The minimums fall short of the interest: balances grow at this payment. */
			diverges: z.boolean(),
			/** Debts left out for want of a rate today (R14). */
			incomplete: z.boolean(),
			debts: z.number().int(),
		})
		.nullable(),
	/**
	 * Signed by the server; envelope.undoSetup takes the budget back with it
	 * while it holds nothing but what this write made. Opaque to clients.
	 */
	restore: z.object({
		data: z.string().min(2).max(200_000),
		sig: z.string().regex(/^[0-9a-f]{64}$/),
	}),
});

/** What v1 answers for a set-up: the engine's result without the web's signed token (v1 mints its own undo token). */
export const setupAnswerSchema = setupResultSchema.omit({ restore: true });

/** What taking a set-up back deleted: the book, and the starting balance row when setup wrote one. */
export const undoSetupResultSchema = z.object({
	bookId: idSchema,
	expenseId: idSchema.nullable(),
});

export const setShareCategoryInputSchema = z.object({
	transactionId: idSchema,
	/** One of your expense categories; null clears it (Everything else). */
	categoryId: idSchema.nullable(),
	/** USER from the picker; undo passes back what was stored before. */
	source: shareCategorySourceSchema.default("USER"),
});

export const shareCategoryResultSchema = z.object({
	shareId: idSchema,
	categoryId: idSchema.nullable(),
	source: shareCategorySourceSchema.nullable(),
	/** What it was: the undo sets it back. */
	previous: z.object({
		categoryId: idSchema.nullable(),
		source: shareCategorySourceSchema.nullable(),
	}),
});

export const setProjectRoutingInputSchema = z
	.object({
		projectId: idSchema,
		routing: projectBudgetRoutingSchema,
		/** ENVELOPE only: every share of yours in the project lands here. */
		envelopeId: idSchema.nullable().default(null),
	})
	.refine(
		(r) => (r.routing === "ENVELOPE") === (r.envelopeId !== null),
		"pick an envelope exactly when counting the project in one envelope",
	);

/**
 * What a change of where projects count did to months that are closed. "kept":
 * they stay as they are, only open months change. "changed": they are computed
 * again (a project taken out of the budget or back in that has something in one
 * of them, or the undo of a change from before 1.29.0). Absent from a server older than 1.29.0.
 */
export const closedMonthsSchema = z.enum(["kept", "changed"]);

export const projectRoutingResultSchema = z.object({
	projectId: idSchema,
	/** Your project_participant row: what the undo sets back. */
	participantId: idSchema,
	routing: projectBudgetRoutingSchema,
	envelopeId: idSchema.nullable(),
	previous: z.object({
		routing: projectBudgetRoutingSchema,
		envelopeId: idSchema.nullable(),
	}),
	closedMonths: closedMonthsSchema.optional(),
});

export const forgiveInputSchema = z.object({
	/** Client id of the forgive (its payment id): retries are idempotent. */
	id: clientIdSchema,
	participant: participantRefSchema,
	/** The balance's currency. */
	currency: currencyCodeSchema,
	/** In `currency`, at most what they owe you there. */
	amount: positiveAmount,
	/** The envelope it is charged to; null: Everything else. */
	envelopeId: idSchema.nullable(),
});

export const forgiveResultSchema = z.object({
	paymentId: idSchema,
	amount: moneySchema,
	/** What leaves the held money and is charged to the envelope, in the book currency; null without a budget. */
	charged: moneySchema.nullable(),
	envelopeId: idSchema.nullable(),
});

export const unforgiveInputSchema = z.object({ paymentId: idSchema });

export const carryOverspendInputSchema = z.object({
	/** Client id of the movement: retries are idempotent. */
	id: clientIdSchema,
	/** The envelope that went over last month; it takes the overspend this month instead. */
	envelopeId: idSchema,
	amount: positiveAmount,
});

/** Fix a negative To assign, or start fresh (reset): one batch this month. */
export const batchInputSchema = z.object({ batchId: clientIdSchema });

export const monthSummaryInputSchema = z.object({ month: monthKeySchema });

export const fillFromTargetsInputSchema = z
	.object({
		month: monthKeySchema.optional(),
		/** Plan only this much (an income that just arrived); default: all of To assign. */
		amount: positiveAmount.optional(),
	})
	.default({});

export const setupPresetInputSchema = z.object({ style: setupStyleSchema });
