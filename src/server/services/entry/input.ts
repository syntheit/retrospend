/**
 * Transport schemas of the Add family (routers/entry.ts, later /api/v1).
 * Amounts and typed rates are decimal strings as typed, days are
 * YYYY-MM-DD in the user's zone. `toExpenseInput` turns a form into the
 * expense service's input; undo inputs come back in the service's own shape
 * (what a mutation returned as `restore`), so they get their own schemas.
 */
import {
	currencyCodeSchema,
	entryDateSchema,
	entryDaySchema,
	restoreText,
	userText,
	userTextOrEmpty,
} from "@retrospend/api-contract/common";
import { toBookingInput } from "@retrospend/domain/expense-input";
import { toFloat } from "@retrospend/domain/precise-decimal";
import { parseDateOnlyIn } from "@retrospend/domain/time-zone";
import { z } from "zod";
import { customRateSchema } from "~/lib/schemas/rate";
import { categoryIdSchema, projectIdSchema } from "~/lib/schemas/row-ids";
import type { CreateExpenseInput } from "../expense.service";

const decimal = z
	.string()
	.regex(/^\d{1,13}(\.\d{1,12})?$/, "Enter an amount like 1234.56")
	.refine((v) => Number(v) > 0, "Enter an amount above zero");
const id = z.string().min(1).max(64);
const rateType = z.string().min(1).max(32);
/** A signed undo payload as restore-token.ts writes it. */
export const signedRestore = z.object({
	data: z.string().min(2).max(200_000),
	sig: z.string().regex(/^[0-9a-f]{64}$/),
});

const expenseFields = {
	title: userText("expense.title", 500),
	amount: decimal,
	currency: currencyCodeSchema,
	date: entryDaySchema,
	categoryId: categoryIdSchema,
	/** A rate type of the pair (official, blue...); omitted: the default. */
	rateType: rateType.optional(),
	/** A typed rate: 1 unit of `currency` = this many of the home currency. */
	customRate: customRateSchema.optional(),
	location: userTextOrEmpty("expense.location", 191).optional(),
	description: userTextOrEmpty("expense.description", 1000).optional(),
	amortizeOver: z.number().int().min(2).max(24).optional(),
	excludeFromAnalytics: z.boolean().optional(),
};

export const expenseFormSchema = z.object({ id, ...expenseFields });
/** The `updatedAt` of the row an edit was made on. */
const madeOn = z.iso.datetime({ offset: true }).optional();
export const expenseEditSchema = expenseFormSchema.extend({
	expectedUpdatedAt: madeOn,
});
export type ExpenseForm = z.infer<typeof expenseFormSchema>;

export function toExpenseInput(
	form: ExpenseForm,
	timeZone: string,
): CreateExpenseInput {
	return { ...toBookingInput(form, timeZone), timeZone };
}

/**
 * What expense.update or expense.delete returned as `restore`. Restore puts
 * back what was stored; its text goes through `restoreText`, which refuses a
 * leading U+0001 and strips other controls, so a legacy title still comes back.
 */
export const expenseRestoreSchema = z.object({
	id,
	title: restoreText(500),
	amount: z.union([z.number().positive(), decimal]),
	currency: currencyCodeSchema,
	date: entryDateSchema,
	exchangeRate: z.number().positive().optional(),
	pricingSource: z.string().max(200).optional(),
	rateType: rateType.optional(),
	customRate: z
		.object({
			base: currencyCodeSchema,
			value: customRateSchema,
			home: currencyCodeSchema.optional(),
		})
		.optional(),
	location: restoreText(191, { empty: true }).optional(),
	description: restoreText(1000, { empty: true }).optional(),
	categoryId: z.string().min(1).optional(),
	amortizeOver: z.number().int().min(2).max(60).optional(),
	excludeFromAnalytics: z.boolean().optional(),
	/** The figures it was saved with, signed by the edit (restore-token.ts); never plain figures. */
	restore: signedRestore.nullish(),
});

/**
 * The web's undo of an edit: the restore plus the `updatedAt` the edit left
 * (what expense.update returned). Required, so an undo can never write over a
 * newer edit; guarded.mutation.ts compares it on the locked row.
 */
export const expenseRevertSchema = expenseRestoreSchema.extend({
	expectedUpdatedAt: z.string().min(1).max(40),
});

const participant = z.object({
	participantType: z.enum(["user", "guest", "shadow"]),
	participantId: z.string().min(1),
});
const splitRow = participant.extend({
	shareAmount: z.number().nonnegative().optional(),
	sharePercentage: z.number().min(0).max(100).optional(),
	shareUnits: z.number().int().positive().optional(),
});
const splitFields = {
	paidBy: participant,
	splitWith: z.array(splitRow).min(1),
	splitMode: z.enum(["EQUAL", "EXACT", "PERCENTAGE", "SHARES"]),
};

const sharedFields = {
	amount: decimal,
	currency: currencyCodeSchema,
	description: userText("shared_expense.description", 500),
	categoryId: categoryIdSchema.optional(),
	date: entryDaySchema,
	notes: userTextOrEmpty("shared_expense.notes", 5000).optional(),
	...splitFields,
};

export const sharedCreateSchema = z.object({
	/** A client id: a repeated create (a double click) writes one row. */
	id: z.uuid().optional(),
	...sharedFields,
	projectId: projectIdSchema.optional(),
});
export const sharedUpdateSchema = z.object({
	id,
	...sharedFields,
	// Sent on every edit, so an emptied note clears it.
	notes: userTextOrEmpty("shared_expense.notes", 5000).nullable(),
	projectId: projectIdSchema.nullable(),
	expectedUpdatedAt: madeOn,
});

/** Days and amounts in the shared service's shape. */
export function toSharedInput<
	T extends { amount: string; date: string; notes?: string | null },
>(form: T, timeZone?: string) {
	return {
		...form,
		amount: toFloat(form.amount),
		date: parseDateOnlyIn(form.date, timeZone),
	};
}

/**
 * What sharedExpense.update returned as `restore`. Its text is `restoreText`,
 * like expenseRestoreSchema.
 */
export const sharedRestoreSchema = z.object({
	id,
	amount: z.number().positive(),
	currency: currencyCodeSchema,
	description: restoreText(500),
	// Left out when it is another person's: the server keeps that one itself.
	categoryId: z.string().nullable().optional(),
	date: entryDateSchema,
	notes: restoreText(5000, { empty: true }).nullable(),
	projectId: z.string().nullable(),
	...splitFields,
	// The fix requests the edit being undone had answered (`answered` of its result).
	reopenFixRequests: z
		.array(
			z.object({
				id: z.string(),
				previousStatus: z.enum(["PENDING", "ACCEPTED"]),
			}),
		)
		.max(50)
		.optional(),
	// Names the server's record of what that edit took off of others (`restore` of its result).
	removedShares: z.uuid().optional(),
});

/**
 * The web's undo of a shared edit: the restore plus the `updatedAt` the edit
 * left (what shared.update returned). Required, so an undo can never write over
 * a newer edit; guarded.mutation.ts compares it on the locked row.
 */
export const sharedRevertSchema = sharedRestoreSchema.extend({
	expectedUpdatedAt: z.string().min(1).max(40),
});

export const sharedDeleteSchema = z.object({
	id,
	confirmUnsettled: z.boolean().optional(),
	// The Undo of a create (see deleteSharedExpense).
	retract: z.boolean().optional(),
	// Keep what Undo needs: the stash that sharedExpense.restore takes.
	keepForUndo: z.boolean().optional(),
});

/** What sharedExpense.delete returned as `stash`. */
export const sharedUndoSchema = z.object({ stash: z.string().min(1).max(200) });

const expenseId = z.string().min(1).max(64);

/** Most rows one categorize move takes (as v1's bulk-category). */
const CATEGORIZE_MAX_IDS = 500;

/**
 * Bulk categorize (web): each move names a category (null: none) and the
 * entries that go into it. An undo is the same write over the `previous`
 * moves the save answered with: `excluded` puts each row's analytics flag
 * back, and `lenient` drops a category deleted since instead of refusing.
 * `expected` is the `stamps` the save answered with, which an undo must return
 * (categorize.mutation.ts refuses an undo without them, or after any row moved).
 */
export const categorizeSchema = z.object({
	moves: z
		.array(
			z.object({
				categoryId: expenseId.nullable(),
				ids: z.array(expenseId).min(1).max(CATEGORIZE_MAX_IDS),
				excluded: z.boolean().optional(),
			}),
		)
		.min(1)
		// An undo has one move per category-and-flag group its rows were in:
		// at most one per row of a max-size move.
		.max(CATEGORIZE_MAX_IDS),
	lenient: z.boolean().optional(),
	expected: z.record(expenseId, z.string().min(1).max(40)).optional(),
});

/** A signed undo payload (restore-token.ts). */
export const restoreTokenSchema = z.object({ token: signedRestore });

export const rateOptionsSchema = z.object({
	currency: currencyCodeSchema,
	date: entryDaySchema,
	/** The amount to book at each type, as typed. */
	amount: decimal.optional(),
	/** A typed rate: 1 unit of `currency` = this much home. */
	customRate: customRateSchema.optional(),
});

/** Who a project expense on that day includes: the project and the expense's day. */
export const projectMembersSchema = z.object({
	projectId: z.string().min(1).max(191),
	date: entryDaySchema,
});

export const defaultRateTypeSchema = z.object({
	homeCurrency: currencyCodeSchema,
	rateType: rateType.nullable(),
});
