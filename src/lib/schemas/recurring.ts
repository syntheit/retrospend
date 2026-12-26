/** Inputs of recurring.create and recurring.update. */
import {
	currencyCodeSchema,
	entryDateSchema,
	entryDaySchema,
	userText,
} from "@retrospend/api-contract/common";
import { z } from "zod";
import { categoryIdSchema } from "~/lib/schemas/row-ids";

/**
 * A template's id. Templates made on a phone carry a client-made uuid, those
 * made here a cuid, so the id is any non-empty string and every query filters
 * by userId (the same rule as the API v1 id).
 */
export const templateIdSchema = z.string().min(1).max(64);

/** The template's updatedAt the caller last read; as an instant, so it compares as time. */
export const templateStampInput = z.iso
	.datetime({ offset: true })
	.transform((stamp) => new Date(stamp))
	.optional();

export const createRecurringInput = z.object({
	/** A client id: a form nobody answered looks for it, and a second save cannot write a second one. */
	id: z.uuid().optional(),
	name: userText("recurring.name", 191),
	amount: z.number().positive(),
	currency: currencyCodeSchema.length(3).default("USD"),
	categoryId: categoryIdSchema.optional(),
	frequency: z.enum(["WEEKLY", "BIWEEKLY", "MONTHLY", "QUARTERLY", "YEARLY"]),
	nextDueDate: entryDateSchema,
	websiteUrl: userText("recurring.websiteUrl", 512).pipe(z.url()).optional(),
	paymentSource: userText("recurring.paymentSource", 191).optional(),
	autoPay: z.boolean().optional(),
});

export const updateRecurringInput = z.object({
	id: templateIdSchema,
	expectedUpdatedAt: templateStampInput,
	name: userText("recurring.name", 191).optional(),
	amount: z.number().positive().optional(),
	currency: currencyCodeSchema.length(3).optional(),
	categoryId: categoryIdSchema.nullable().optional(),
	frequency: z
		.enum(["WEEKLY", "BIWEEKLY", "MONTHLY", "QUARTERLY", "YEARLY"])
		.optional(),
	nextDueDate: entryDateSchema.optional(),
	websiteUrl: userText("recurring.websiteUrl", 512)
		.pipe(z.url())
		.nullable()
		.optional(),
	paymentSource: userText("recurring.paymentSource", 191).nullable().optional(),
	autoPay: z.boolean().optional(),
	isActive: z.boolean().optional(),
});

/** Confirming a due template (recurring.confirmAndCreate). */
export const confirmRecurringInput = z.object({
	id: templateIdSchema,
	// The due date the user is confirming. When sent, a repeat of the same
	// confirm (double click, second tab) is rejected instead of booking the
	// next period.
	dueDate: z.date().optional(),
	// The real amount, required for a template whose amount varies (ASK).
	amount: z.number().positive().optional(),
	paidOn: entryDaySchema.optional(),
	expectedUpdatedAt: templateStampInput,
});
