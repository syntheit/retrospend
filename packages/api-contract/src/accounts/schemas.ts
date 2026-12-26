import * as z from "zod";
import { nonNegativeAmount } from "../budget/basics";
import { daySchema, entryDaySchema } from "../common/day";
import { currencyCodeSchema, moneySchema } from "../common/money";
import { userText } from "../common/user-text";
import { idSchema, timestampSchema } from "../core";

export const ACCOUNT_TYPES = [
	"CASH",
	"INVESTMENT",
	"CRYPTO",
	"REAL_ESTATE",
	"VEHICLE",
	"LIABILITY_LOAN",
	"LIABILITY_CREDIT_CARD",
	"LIABILITY_MORTGAGE",
] as const;

export const accountTypeSchema = z
	.enum(ACCOUNT_TYPES)
	.meta({ id: "AccountType" });

/** Balance columns are Decimal(19,8): 11 digits before the point, 8 after. */
export const BALANCE_TEXT_PATTERN = /^-?\d{1,11}(\.\d{1,8})?$/;

export const balanceTextSchema = z
	.string()
	.regex(
		BALANCE_TEXT_PATTERN,
		"Use digits and at most 8 decimals, like 1234.56",
	)
	.meta({
		id: "BalanceText",
		description:
			"A balance as decimal text in the account's currency, as typed: what you hold, or what you owe on a liability. Zero and a minus sign are allowed.",
		examples: ["1234.56"],
	});

/**
 * The account's version: it moves by 1 when a device-editable column changes
 * (type, currency, rate type, closed day, in budget, liquid, interest, minimum
 * payment, due day), never for a balance, a counted move, an icon or a name.
 */
export const accountVersionSchema = z.int().min(0).meta({
	description:
		"The account's version. It moves when a field you can edit changes, not when money moves through it, its icon changes or it is renamed.",
});

/** The guard a write sends: the version it read, refused with 409 account_changed when the account moved. */
export const expectedVersionSchema = accountVersionSchema.optional().meta({
	description:
		"The `version` you last read. If the account changed since, the answer is 409 account_changed and nothing is written. Left out, nothing is checked.",
});

/** The account's stored rate is Decimal(18,6). */
export const accountRateTextSchema = z
	.string()
	.regex(
		/^\d{1,12}(\.\d{1,6})?$/,
		"Use digits and at most 6 decimals, like 1412.5",
	)
	.refine((v) => /[1-9]/.test(v), "Must be above zero")
	.meta({
		id: "AccountRateText",
		description:
			"A typed rate for the custom rate type: 1 USD (or 1 coin) is this many units of the account's currency.",
		examples: ["1412.5"],
	});

const percentTextSchema = z
	.string()
	.regex(/^\d{1,3}(\.\d{1,6})?$/, "A yearly rate like 24.5")
	.meta({ id: "PercentText", examples: ["24.5"] });

const rateTypeNameSchema = z.string().min(1).max(32);

/** What a person fills in when they add or edit an account. */
export const accountFieldsSchema = z.object({
	name: userText("account.name", 191),
	type: accountTypeSchema,
	currency: currencyCodeSchema
		.length(3)
		.meta({ description: "Three letters." }),
	balance: balanceTextSchema,
	rateType: rateTypeNameSchema.nullish().meta({
		description: "official, blue, mep, custom...; omitted: the default.",
	}),
	exchangeRate: accountRateTextSchema
		.nullish()
		.meta({ description: "Only for the custom rate type." }),
	isLiquid: z.boolean().default(false),
	interestRate: percentTextSchema.nullish(),
	minimumPayment: nonNegativeAmount.nullish(),
	dueDay: z.int().min(1).max(31).nullish(),
	inBudget: z.boolean().nullish().meta({
		description:
			"Part of my budget; omitted keeps the default for its kind and currency.",
	}),
});

export const createAccountSchema = accountFieldsSchema
	.extend({
		id: z.uuid().optional().meta({
			description:
				"A client-made id. Sending the same id twice is a conflict, not a second account.",
		}),
	})
	.meta({ id: "CreateAccount" });

/** Update balance and Replace: the stored balance the caller saw, compared as a number. */
export const expectedBalanceSchema = balanceTextSchema.optional().meta({
	description:
		"The stored `balance` you last read (what you hold, or what you owe on a liability). Compared as a number, so 1000 equals 1000.00. If the balance moved since, the answer is 409 account_changed and nothing is written. Left out, nothing is checked.",
});

/** Client-made ids for the rows an account write can create; each is used only when that row is written. */
const legIdSchema = z.uuid().optional().meta({
	description:
		"A client-made id for the Not logged leg, used only when the balance changes. A taken id is 409 id_taken and nothing is written.",
});
const rateTypeIdSchema = z.uuid().optional().meta({
	description:
		"A client-made id for the rate switch row, used only when the rate type changes. A taken id is 409 id_taken and nothing is written.",
});

export const updateAccountSchema = accountFieldsSchema
	.extend({
		id: idSchema,
		name: accountFieldsSchema.shape.name.optional().meta({
			description: "Left out: it keeps its name.",
		}),
		balance: balanceTextSchema.optional().meta({
			description:
				"Left out: it keeps its balance, whatever moved it meanwhile. Send it only when it changed.",
		}),
		legId: legIdSchema,
		rateTypeId: rateTypeIdSchema,
		expectedVersion: expectedVersionSchema,
		expectedBalance: expectedBalanceSchema,
	})
	.meta({ id: "UpdateAccount" });

export const accountIdParamsSchema = z.object({ id: idSchema });

/** Close and reopen: the id, and the version the caller read. */
export const accountStateParamsSchema = z
	.object({ id: idSchema, expectedVersion: expectedVersionSchema })
	.meta({ id: "AccountState" });

/**
 * The icon kinds, once. The Prisma enum, the app's type and the picker follow
 * this list (src/lib/account-icons ties it to Prisma). Kinds may grow: a
 * client that meets one it does not know draws the default mark.
 */
export const ACCOUNT_ICON_KINDS = [
	"BRAND",
	"MONOGRAM",
	"IMAGE",
	"GLYPH",
	"FLAG",
] as const;

/** The glyph slugs a GLYPH icon can name. The drawing for each lives with the client. */
export const ACCOUNT_GLYPHS = [
	"car",
	"house",
	"building",
	"landmark",
	"wallet",
	"piggy-bank",
	"banknote",
	"coins",
	"credit-card",
	"bitcoin",
	"gem",
	"briefcase",
	"chart-line",
	"graduation-cap",
	"plane",
	"gift",
] as const;

export const accountIconSchema = z
	.object({
		kind: z.enum(ACCOUNT_ICON_KINDS),
		value: z.string().meta({
			description: `BRAND: a bundled logo slug, like revolut. MONOGRAM: an avatar palette slot, avatar-1 to avatar-8; the mark is the first letter of the name on that color. IMAGE: the URL path of the picture the person uploaded, like /api/images/accounts/<id>-<ms>.webp. GLYPH: a drawing slug: ${ACCOUNT_GLYPHS.slice(0, -1).join(", ")} or ${ACCOUNT_GLYPHS.at(-1)}. FLAG: a lower case ISO 3166-1 alpha-2 country code, or eu, like ar.`,
		}),
	})
	.meta({
		id: "AccountIcon",
		description:
			"The mark shown beside the account. Absent (null) means the default glyph for its type. Kinds may grow: a kind you do not know means the default mark.",
	});

export const accountItemSchema = z
	.object({
		id: idSchema,
		name: z.string(),
		type: accountTypeSchema,
		currency: currencyCodeSchema,
		/** What it holds, or what you owe on a liability, in its own currency. */
		balance: moneySchema,
		/** Worth in the home currency today; liabilities are negative. Null: no rate for its currency (never 1). */
		value: moneySchema.nullable(),
		inBudget: z.boolean(),
		isLiquid: z.boolean(),
		rateType: z.string().nullable(),
		/**
		 * What it is valued at: home currency per 1 unit of its currency,
		 * unrounded. Null in the home currency or without a rate. Show it as a
		 * number of at least 1, always beside the rate type.
		 */
		rate: z.string().nullable(),
		closedAt: timestampSchema.nullable(),
		interestRate: z
			.string()
			.nullable()
			.meta({ description: "Yearly percent as text." }),
		minimumPayment: moneySchema.nullable(),
		dueDay: z.int().nullable(),
		icon: accountIconSchema.nullable(),
		version: accountVersionSchema,
		updatedAt: timestampSchema,
	})
	.meta({ id: "Account" });

/**
 * What PUT /accounts/{id} answers: the account, and which of the client ids
 * it sent the write used. Each is null when that row was not written (the
 * balance did not change, or the rate type did not) or no id was sent, so a
 * client that sent ids knows which of its rows exist.
 */
export const accountUpdatedSchema = accountItemSchema
	.extend({
		legId: idSchema.nullable().meta({
			description:
				"The `legId` sent, when the balance changed and the Not logged leg was written under it; otherwise null.",
		}),
		rateTypeId: idSchema.nullable().meta({
			description:
				"The `rateTypeId` sent, when the rate type changed and the switch was written under it; otherwise null.",
		}),
	})
	.meta({ id: "AccountUpdated" });

export const accountListSchema = z
	.object({
		home: currencyCodeSchema,
		accounts: z.array(accountItemSchema),
	})
	.meta({ id: "AccountList" });

export const legSourceSchema = z.enum([
	"INCOME",
	"TRANSFER",
	"FEE",
	"BALANCE_UPDATE",
]);

export const accountLegSchema = z
	.object({
		id: idSchema,
		date: daySchema,
		source: legSourceSchema,
		/** Signed in what you have, in the account's currency. */
		amount: moneySchema,
		transferId: idSchema.nullable(),
		expenseId: idSchema.nullable(),
		/** A balance update's leg is its Not logged difference. */
		notLogged: z.boolean(),
	})
	.meta({ id: "AccountLeg" });

export const accountDetailSchema = accountItemSchema
	.extend({
		/** Units of the balance the budget already counts (a Move in). */
		countedUnits: moneySchema,
		rateTypeHistory: z.array(
			z.object({ from: daySchema, type: z.string().nullable() }),
		),
		/** The newest 200 legs. */
		legs: z.array(accountLegSchema),
	})
	.meta({ id: "AccountDetail" });

export const NET_WORTH_PARTS = [
	"income",
	"spending",
	"exchange",
	"notLogged",
	"revaluation",
	"opened",
	"closed",
] as const;

export const netWorthQuerySchema = z.object({
	days: z.coerce
		.number()
		.int()
		.min(1)
		.max(366)
		.default(90)
		.meta({ description: "How many days the series covers, ending today." }),
	changeDays: z.coerce
		.number()
		.int()
		.min(1)
		.max(366)
		.default(30)
		.meta({ description: "The span the change breakdown covers." }),
});

export const netWorthSchema = z
	.object({
		currency: currencyCodeSchema,
		/** Null when a rate is missing (never 1). */
		netWorth: moneySchema.nullable(),
		/** Why net worth moved over `changeDays`; the parts add up to the total. Null when a rate is missing. */
		change: z
			.object({
				days: z.int(),
				total: moneySchema,
				parts: z.object(
					Object.fromEntries(NET_WORTH_PARTS.map((p) => [p, moneySchema])) as {
						[K in (typeof NET_WORTH_PARTS)[number]]: typeof moneySchema;
					},
				),
			})
			.nullable(),
		/** One point a day: accounts and Not tracked on that day, with what people owe each other at today's value. Null on a day a rate is missing. */
		series: z.array(
			z.object({ date: daySchema, value: moneySchema.nullable() }),
		),
	})
	.meta({ id: "NetWorth" });

export const WEALTH_GROUPS = [
	"cash",
	"investments",
	"crypto",
	"property",
	"liabilities",
] as const;

export const wealthGroupKeySchema = z
	.enum(WEALTH_GROUPS)
	.meta({ id: "WealthGroupKey" });

export const wealthSummarySchema = z
	.object({
		home: currencyCodeSchema,
		/** The Wealth page's net worth: accounts valued at their rates. */
		netWorth: moneySchema,
		/** The last 30 days; null with no history that old. */
		change: z
			.object({
				days: z.int(),
				total: moneySchema,
				basis: z.int().nullable().meta({
					description:
						"The change as basis points of net worth 30 days ago (250 = 2.5%); null when that was zero.",
				}),
			})
			.nullable(),
		/** Groups that hold an account, in a fixed order. */
		groups: z.array(
			z.object({
				key: wealthGroupKeySchema,
				/** Sum of the group's home values; liabilities are negative; an account with no rate is left out. */
				total: moneySchema,
				/** The group's color slot: ranked by total, largest first, a group at or below zero after the positive ones; null for liabilities, which are not part of the bar. */
				series: z.int().min(1).nullable(),
			}),
		),
		/** What you own by group (liabilities left out), largest first. Only groups with a total above zero are slices, and shares are of the slices' sum, so a group at or below zero is not listed. */
		allocation: z.array(
			z.object({
				key: wealthGroupKeySchema,
				/** The group's counted value in the home currency. */
				value: moneySchema,
				/** Its share of the slices' sum, in basis points (2500 = 25%). */
				share: z.int().min(0).max(10_000),
				/** The chart color slot, 1 for the largest. */
				series: z.int().min(1),
			}),
		),
		/** Open liquid accounts in the home currency. */
		liquid: moneySchema,
		/** How long liquid money lasts at the average monthly spending; null when either is zero. */
		runway: z
			.object({
				months: z.number().meta({ description: "One decimal." }),
				monthly: moneySchema,
			})
			.nullable(),
		/** What people owe each other, in the home currency; null when a rate is missing. */
		owed: z.object({ toYou: moneySchema, youOwe: moneySchema }).nullable(),
		/** Money moved with no account, at today's value; null when a rate is missing. */
		notTracked: moneySchema.nullable(),
		/** Open accounts left out of the totals for want of a rate. */
		missingRates: z.int().min(0),
	})
	.meta({ id: "WealthSummary" });

export const defaultAccountsSchema = z
	.object({
		defaults: z.record(z.string(), idSchema),
	})
	.meta({ id: "DefaultAccounts" });

export const setDefaultAccountSchema = z.object({
	currency: currencyCodeSchema,
	accountId: idSchema.nullable(),
});

/**
 * How the accounts list is ordered. `custom` follows the order you set by
 * dragging; the others sort by what the account holds, its name, its kind or
 * when it last changed.
 */
export const ACCOUNT_SORTS = [
	"custom",
	"value",
	"name",
	"type",
	"updated",
] as const;

export const accountSortSchema = z
	.enum(ACCOUNT_SORTS)
	.meta({ id: "AccountSort" });

/** The ids in the custom order are at most this many (a sanity cap, not a limit anyone meets). */
export const MAX_CUSTOM_ORDER = 1000;

export const accountOrderSchema = z
	.object({
		sort: accountSortSchema,
		/** Account ids in your custom order. New accounts are not in it until you place them. */
		order: z.array(idSchema).max(MAX_CUSTOM_ORDER),
	})
	.meta({ id: "AccountOrder" });

export const setAccountOrderSchema = z
	.object({
		sort: accountSortSchema.optional(),
		order: z.array(idSchema).max(MAX_CUSTOM_ORDER).optional(),
	})
	.refine((v) => v.sort !== undefined || v.order !== undefined, {
		message: "Send a sort, an order or both",
	});

export const exportCsvSchema = z.object({ csv: z.string() });

// ── Write inputs and results ────────────────────────────────────────────────

export const updateBalanceSchema = z
	.object({
		id: idSchema,
		balance: balanceTextSchema,
		rateType: rateTypeNameSchema.nullish().meta({
			description: "A new rate type switches from today.",
		}),
		exchangeRate: accountRateTextSchema.nullish(),
		legId: legIdSchema,
		rateTypeId: rateTypeIdSchema,
		expectedBalance: expectedBalanceSchema,
		expectedVersion: expectedVersionSchema,
	})
	.meta({ id: "UpdateBalance" });

const rateSwitchSchema = z.object({
	rateTypeId: idSchema,
	from: daySchema,
	rateType: z.string().nullable(),
	/** The type days before `from` keep. */
	earlier: z.string().nullable(),
	/** What the switch did to the account's value on its day; null when a rate is missing. */
	revaluation: moneySchema.nullable(),
});

export const balanceUpdateSchema = z
	.object({
		accountId: idSchema,
		name: z.string(),
		before: moneySchema,
		after: moneySchema,
		/** The Not logged difference in what you have; zero when the balance was already right. */
		notLogged: moneySchema,
		rateSwitch: rateSwitchSchema.nullable(),
		/** The Not logged leg this wrote; null when the balance was already right. */
		legId: idSchema.nullable(),
		/** The account's stored rate before the update. */
		previousRate: z.string().nullable(),
		/** The account's version after the update. */
		version: accountVersionSchema,
	})
	.meta({ id: "BalanceUpdate" });

export const setRateTypeSchema = z
	.object({
		id: idSchema,
		rateType: rateTypeNameSchema.nullable().meta({
			description: "Null is the default pick.",
		}),
		from: entryDaySchema.nullish().meta({ description: "Today when omitted." }),
		rateTypeId: rateTypeIdSchema,
		expectedVersion: expectedVersionSchema,
	})
	.meta({ id: "SetAccountRateType" });

export const rateTypeSwitchSchema = rateSwitchSchema
	.extend({
		/** The account's version after the switch. */
		version: accountVersionSchema,
	})
	.meta({ id: "RateTypeSwitch" });

export const accountRemovedSchema = z.object({ id: idSchema });

export const accountBalanceRevertedSchema = z.object({
	accountId: idSchema,
	balance: moneySchema,
	version: accountVersionSchema,
});

export const accountRateRevertedSchema = z.object({
	accountId: idSchema,
	rateType: z.string().nullable(),
	version: accountVersionSchema,
});
