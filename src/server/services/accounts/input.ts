/**
 * Transport schemas for accounts, transfers and income (routers/wealth.ts,
 * later /api/v1). Money moved between places is a decimal string, never a
 * float: the services read it as typed (I21). The legacy account forms keep
 * their number fields until stream 4 rebuilds them.
 */
import {
	ACCOUNT_ICON_KINDS,
	accountRateTextSchema,
} from "@retrospend/api-contract";
import {
	currencyCodeSchema,
	entryDaySchema,
	restoreText,
	userText,
	userTextOrEmpty,
} from "@retrospend/api-contract/common";

export { setAccountOrderSchema } from "@retrospend/api-contract";

import { z } from "zod";
import { restChoiceSchema } from "~/lib/schemas/envelope";
import { customRateSchema } from "~/lib/schemas/rate";
import { templateIdSchema } from "~/lib/schemas/recurring";
import { accountIdSchema } from "~/lib/schemas/row-ids";
import { signedRestore } from "~/server/services/entry/input";
import { AssetType, RecurringFrequency, TransferKind } from "~prisma";

const decimal = z
	.string()
	.regex(/^-?\d{1,13}(\.\d{1,8})?$/, "Enter an amount like 1234.56");
const positive = decimal.refine(
	(v) => !v.startsWith("-"),
	"Enter an amount above zero",
);
const id = z.string().min(1);
const rateType = z.string().min(1).max(32);

const accountFields = {
	name: userText("account.name", 191),
	type: z.enum(AssetType),
	currency: currencyCodeSchema.length(3),
	balance: z.number(),
	/** A custom rate as decimal text (never a float), within the column: DECIMAL(18,6). */
	exchangeRate: accountRateTextSchema.optional(),
	exchangeRateType: z.string().optional(),
	isLiquid: z.boolean().default(false),
	interestRate: z.number().optional(),
	minimumPayment: z.number().optional(),
	dueDate: z.number().int().min(1).max(31).optional(),
	inBudget: z.boolean().nullish(),
};

export const createAccountSchema = z.object({
	/** A client id: a form nobody answered looks for it, and a second save cannot add a second account. */
	id: z.uuid().optional(),
	...accountFields,
});
/** An edit leaves out a name or a balance nobody touched: they stay as they are. */
export const editAccountSchema = z.object({
	id: accountIdSchema,
	...accountFields,
	name: accountFields.name.optional(),
	balance: accountFields.balance.optional(),
	/** The account as the form read it: its version, and its stored balance with every digit when a balance is sent. */
	expectedVersion: z.number().int().min(0).optional(),
	expectedBalance: decimal.optional(),
	/** For an Undo: the name the edit wrote. `name` is left out once the account has another one. */
	expectedName: z.string().optional(),
});

/**
 * Any kind but a picture, or null for the default glyph. An uploaded picture
 * goes through POST /api/upload/account-icon, never this. The kinds are the
 * contract's list, so a new kind is settable here without another edit.
 */
export const setAccountIconSchema = z.object({
	id: accountIdSchema,
	icon: z
		.object({
			kind: z.enum(ACCOUNT_ICON_KINDS).exclude(["IMAGE"]),
			value: z.string().min(1).max(40),
		})
		.nullable(),
});

export const importAccountsSchema = z.object({
	rows: z
		.array(
			z.object({
				name: userText("account.name", 191),
				type: z.enum(AssetType),
				currency: currencyCodeSchema.length(3),
				balance: z.number(),
				isLiquid: z.boolean(),
				interestRate: z.number().optional().nullable(),
				minimumPayment: z.number().optional().nullable(),
				dueDate: z.number().int().min(1).max(31).optional().nullable(),
			}),
		)
		.max(1000),
});

/** The old Update balance dialog: a number, as before. */
export const legacyBalanceSchema = z.object({
	assetId: accountIdSchema,
	newBalance: z.number(),
	exchangeRate: accountRateTextSchema.optional(),
	exchangeRateType: z.string().optional(),
	/** The account as the sheet read it: one that arrives late replaces no newer balance. */
	expectedVersion: z.number().int().min(0).optional(),
	expectedBalance: decimal.optional(),
});

export const revertBalanceUpdateSchema = z.object({
	accountId: id,
	legId: id.nullable(),
	rateTypeId: id.nullable(),
	/** The update's previousRate, put back as stored. */
	previousRate: z
		.string()
		.regex(/^\d{1,16}(\.\d{1,12})?$/, "Enter a rate like 1412.5")
		.nullish(),
	/** The account as the update left it (web-balance.mutation.ts). */
	stamp: z.string(),
});

export const setRateTypeSchema = z.object({
	accountId: id,
	rateType: rateType.nullable(),
	from: entryDaySchema.nullish(),
});

export const setDefaultAccountSchema = z.object({
	currency: currencyCodeSchema,
	accountId: id.nullable(),
});

export const createTransferSchema = z.object({
	/** A client id: a repeated save (a double click) writes one move. */
	id: z.uuid().optional(),
	fromAccountId: id.nullable(),
	toAccountId: id.nullable(),
	fromCurrency: currencyCodeSchema.nullish(),
	toCurrency: currencyCodeSchema.nullish(),
	fromAmount: positive,
	toAmount: positive.nullish(),
	kind: z.enum(TransferKind).nullish(),
	date: entryDaySchema.nullish(),
	note: userTextOrEmpty("transfer.note", 500).nullish(),
	fee: z.object({ amount: positive, accountId: id.nullish() }).nullish(),
	envelopeId: id.nullish(),
	putIn: id.nullish(),
});

/**
 * The undo of a delete brings the move back with its own id. Restore puts back
 * what was stored; the note goes through `restoreText` (a leading U+0001 is
 * refused, other controls are stripped).
 */
export const recreateTransferSchema = createTransferSchema.extend({
	id,
	note: restoreText(500, { empty: true }).nullish(),
});

export const transferIdSchema = z.object({ transferId: id });

export const addIncomeSchema = z.object({
	/** A client id: a repeated save (a double click) writes one income. */
	id: z.uuid().optional(),
	title: userText("income.title", 191),
	amount: positive,
	currency: currencyCodeSchema,
	rateType: rateType.nullish(),
	/** A typed rate: 1 unit of `currency` = this much home (up to 12 decimals). */
	customRate: customRateSchema.nullish(),
	categoryId: id.nullish(),
	description: userTextOrEmpty("income.description", 1000).nullish(),
	date: entryDaySchema.nullish(),
	into: id.nullish(),
	keep: z.boolean().nullish(),
	repeats: z
		.object({
			frequency: z.enum(RecurringFrequency),
			next: entryDaySchema.nullish(),
		})
		.nullish(),
	usePlan: z.boolean().optional(),
	/** Where Use my plan puts the rest; Leave it when omitted. */
	planRest: restChoiceSchema.optional(),
});

/**
 * income.delete's recreate input: the same row, at the rates it was booked at.
 * Restore puts back what was stored; title and description go through
 * `restoreText` (a leading U+0001 is refused, other controls are stripped).
 */
export const recreateIncomeSchema = addIncomeSchema.extend({
	id,
	title: restoreText(191),
	description: restoreText(1000, { empty: true }).nullish(),
	/** The rates and units it was booked at, signed by the delete (restore-token.ts); never plain figures. */
	restore: signedRestore.nullish(),
});

export const deleteIncomeSchema = z.object({
	expenseId: id,
	templateId: id.nullish(),
});

export const moveInSchema = z.union([
	z.object({
		expenseId: id,
		putIn: id.nullish(),
		date: entryDaySchema.nullish(),
	}),
	z.object({
		/** Client id of the move: its undo removes exactly this one. */
		id: z.string().uuid(),
		accountId: id,
		units: positive,
		putIn: id.nullish(),
		date: entryDaySchema.nullish(),
	}),
]);

export const confirmRecurringIncomeSchema = z.object({
	templateId: templateIdSchema,
	dueDate: z.date().nullish(),
	/** The real amount as typed, when the template's amount varies. */
	amount: positive.nullish(),
	rateType: rateType.nullish(),
	customRate: customRateSchema.nullish(),
	into: id.nullish(),
	keep: z.boolean().nullish(),
	usePlan: z.boolean().optional(),
	/** Where Use my plan puts the rest; Leave it when omitted. */
	planRest: restChoiceSchema.optional(),
});

export const unconfirmRecurringIncomeSchema = z.object({ expenseId: id });
