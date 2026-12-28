/**
 * What protection seals: the one list of every table and column that moves into
 * the vault when an account turns protection on (e2ee-plan-2026-12-24, part 1).
 * The server (export, commit, restore, the database guard) and the phone (what
 * it seals, what it sends back) both read this file, and nothing else keeps a
 * list of its own. The tables that stay on the server, or are deleted, are in
 * inventory-plain.ts with a reason each. `P09` in
 * src/server/services/protection/inventory.test.ts fails on a table or column
 * of prisma/schema.prisma that is in neither file.
 *
 * Three kinds of sealed data:
 * - `SEALED_TABLES`: whole rows. Every column goes into the record, the rows
 *   are deleted at turn-on, and a database trigger refuses new ones until
 *   protection is off again (migration 20261224100000_protection_guard).
 * - `SEALED_COLUMNS`: a row that stays on the server because other people or
 *   sign-in need it, with a few personal columns that move out. The record is
 *   the key and those columns; at turn-on they get their `cleared` value.
 *
 * - `SEALED_FILES`: an uploaded file that is deleted at turn-on. The record holds
 *   its bytes, and the phone must seal it like a row: the digest covers it.
 *
 * Models are named as Prisma names them. A record's payload is `{ table, row }`
 * where `table` is the model name and `row` is the wire form (row-wire.ts).
 */

/**
 * How a column's value travels: a Prisma scalar, enums as String, a decimal
 * with its precision and scale, `Date` for a day with no time. A trailing `?`
 * is nullable, `[]` a list.
 */
export type ColumnType = string;

/**
 * How a row finds its owner:
 * - `user`: its `userId`.
 * - `creator`: a budget book, by `createdById`, when it is personal and has no
 *   other member. A book shared with someone is shared data and stays.
 * - `book`: through `bookId`, to a book of the `creator` kind.
 * The database owns the rule for books: `protection_book_owner()`.
 */
export type SealedOwner = "user" | "creator" | "book";

export interface SealedTable {
	/** The SQL table. */
	readonly table: string;
	readonly owner: SealedOwner;
	/** The primary key. */
	readonly key: readonly string[];
	/** Every sealed column and its type. */
	readonly columns: Readonly<Record<string, ColumnType>>;
	/** Column to the model it names. `User` is always the owner. */
	readonly refs: Readonly<Record<string, string>>;
	/** Columns that are not in the record because the server makes them again, and why. */
	readonly rebuilt?: Readonly<Record<string, string>>;
	/**
	 * Columns younger than the first sealed records, each with the value it has in
	 * a record without it: one an older app made (completeRecord, row-wire.ts).
	 */
	readonly added?: Readonly<Record<string, null>>;
	/** Rows of this table that stay on the server: those where `column` is `value`. */
	readonly plainRows?: {
		readonly column: string;
		readonly value: string;
		readonly why: string;
	};
}

/**
 * In the order a restore writes them: a row comes after the rows it names,
 * except where the foreign key is deferrable (the migration lists those). The
 * legs come before their accounts on purpose: the trigger that moves a balance
 * with a leg finds no account to move, so the balances, counted units and
 * versions the accounts and snapshots carry are stored as they were.
 */
export const SEALED_TABLES = {
	Category: {
		table: "category",
		owner: "user",
		key: ["id"],
		columns: {
			id: "String",
			name: "String",
			color: "String",
			icon: "String?",
			isFixed: "Boolean",
			excludeByDefault: "Boolean",
			kind: "String",
			version: "Int",
			userId: "String",
		},
		refs: { userId: "User" },
		rebuilt: {
			nameIndex:
				"A keyed hash of the name under the server's own data key; the restore makes it again",
		},
	},
	RecurringTemplate: {
		table: "recurring_template",
		owner: "user",
		key: ["id"],
		columns: {
			id: "String",
			userId: "String",
			name: "String",
			amount: "Decimal(19,8)",
			currency: "String",
			categoryId: "String?",
			direction: "String",
			amountMode: "String",
			frequency: "String",
			nextDueDate: "DateTime",
			anchorDay: "Int?",
			websiteUrl: "String?",
			paymentSource: "String?",
			autoPay: "Boolean",
			isActive: "Boolean",
			createdAt: "DateTime",
			updatedAt: "DateTime",
		},
		refs: { userId: "User", categoryId: "Category" },
	},
	AccountLeg: {
		table: "account_leg",
		owner: "user",
		key: ["id"],
		columns: {
			id: "String",
			userId: "String",
			accountId: "String?",
			currency: "String",
			amount: "Decimal(19,8)",
			homeAmount: "Decimal(19,8)?",
			homeCurrency: "String?",
			date: "DateTime",
			source: "String",
			transferId: "String?",
			expenseId: "String?",
			countedUnits: "Decimal(19,8)",
			createdAt: "DateTime",
		},
		refs: {
			userId: "User",
			accountId: "AssetAccount",
			transferId: "Transfer",
			expenseId: "Expense",
		},
	},
	AssetAccount: {
		table: "asset_account",
		owner: "user",
		key: ["id"],
		columns: {
			id: "String",
			userId: "String",
			name: "String",
			type: "String",
			currency: "String",
			balance: "Decimal(19,8)",
			exchangeRate: "Decimal(18,6)?",
			exchangeRateType: "String?",
			isLiquid: "Boolean",
			interestRate: "Decimal(9,6)?",
			minimumPayment: "Decimal(19,8)?",
			dueDate: "Int?",
			inBudget: "Boolean?",
			countedUnits: "Decimal(19,8)",
			closedAt: "DateTime?",
			iconKind: "String?",
			iconValue: "String?",
			version: "Int",
			createdAt: "DateTime",
			updatedAt: "DateTime",
		},
		refs: { userId: "User" },
	},
	AssetSnapshot: {
		table: "asset_snapshot",
		owner: "user",
		key: ["id"],
		columns: {
			id: "String",
			accountId: "String",
			userId: "String",
			date: "DateTime",
			balance: "Decimal(19,8)",
			balanceInUSD: "Decimal(12,2)",
			currency: "String?",
			type: "String?",
			exchangeRateType: "String?",
			recordedAt: "DateTime",
		},
		refs: { accountId: "AssetAccount", userId: "User" },
	},
	AssetHistory: {
		table: "asset_history",
		owner: "user",
		key: ["id"],
		columns: {
			id: "String",
			assetId: "String",
			userId: "String",
			balance: "Decimal(19,8)",
			recordedAt: "DateTime",
		},
		refs: { assetId: "AssetAccount", userId: "User" },
	},
	AssetRateType: {
		table: "asset_rate_type",
		owner: "user",
		key: ["id"],
		columns: {
			id: "String",
			userId: "String",
			accountId: "String",
			from: "DateTime",
			type: "String?",
			previousType: "String?",
			createdAt: "DateTime",
		},
		refs: { userId: "User", accountId: "AssetAccount" },
	},
	Expense: {
		table: "expense",
		owner: "user",
		key: ["id"],
		columns: {
			id: "String",
			userId: "String",
			title: "String",
			amount: "Decimal(19,8)",
			currency: "String",
			date: "DateTime",
			categoryId: "String?",
			amountInUSD: "Decimal(12,2)",
			exchangeRate: "Decimal(18,6)",
			pricingSource: "String",
			location: "String?",
			description: "String?",
			status: "String",
			createdAt: "DateTime",
			updatedAt: "DateTime",
			isAmortizedParent: "Boolean",
			isAmortizedChild: "Boolean",
			parentId: "String?",
			recurringTemplateId: "String?",
			excludeFromAnalytics: "Boolean",
			direction: "String",
			entryKind: "String",
			inType: "String?",
			amortizeMode: "String",
			keepInWealth: "Boolean",
			budgetEnvelopeId: "String?",
			movedInAt: "DateTime?",
			planBatchId: "String?",
			rateType: "String?",
			homeCurrency: "String?",
			homeRate: "Decimal(28,12)?",
			homeAmount: "Decimal(19,8)?",
			importFingerprint: "String?",
		},
		refs: {
			parentId: "Expense",
			recurringTemplateId: "RecurringTemplate",
			categoryId: "Category",
			userId: "User",
			budgetEnvelopeId: "Envelope",
		},
	},
	Transfer: {
		table: "transfer",
		owner: "user",
		key: ["id"],
		columns: {
			id: "String",
			userId: "String",
			kind: "String",
			date: "DateTime",
			fromAccountId: "String?",
			fromAmount: "Decimal(19,8)",
			fromCurrency: "String",
			toAccountId: "String?",
			toAmount: "Decimal(19,8)",
			toCurrency: "String",
			referenceRateType: "String?",
			feeExpenseId: "String?",
			countedFromUnits: "Decimal(19,8)",
			countedToUnits: "Decimal(19,8)",
			note: "String?",
			createdAt: "DateTime",
		},
		refs: {
			userId: "User",
			fromAccountId: "AssetAccount",
			toAccountId: "AssetAccount",
			feeExpenseId: "Expense",
		},
	},
	BudgetBook: {
		table: "budget_book",
		owner: "creator",
		key: ["id"],
		columns: {
			id: "String",
			name: "String",
			isPersonal: "Boolean",
			currency: "String",
			style: "String",
			fundingSource: "String",
			pausedAt: "DateTime?",
			weekStartDay: "Int",
			monthStartDay: "Int",
			dirtyFromMonth: "Int?",
			timeZone: "String",
			timeZoneConfirmed: "Boolean",
			startDate: "DateTime",
			startMonth: "Int",
			defaultEnvelopeId: "String?",
			startingBalanceExpenseId: "String?",
			startingMoneyConfirmedAt: "DateTime?",
			legacyMigrationRunId: "String?",
			legacyMigratedAt: "DateTime?",
			legacyNoticeSeenAt: "DateTime?",
			legacyHiddenIds: "String[]",
			lastOpenedAt: "DateTime?",
			welcomeBackFrom: "DateTime?",
			reconciledAt: "DateTime?",
			planFundFrom: "Int?",
			styleUndo: "Json?",
			leftProjects: "Json?",
			payFrequency: "String?",
			payAnchor: "Date?",
			createdById: "String",
			createdAt: "DateTime",
			updatedAt: "DateTime",
		},
		refs: {
			createdById: "User",
			defaultEnvelopeId: "Envelope",
			startingBalanceExpenseId: "Expense",
		},
		added: { leftProjects: null },
	},
	BudgetMember: {
		table: "budget_member",
		owner: "book",
		key: ["id"],
		columns: {
			id: "String",
			bookId: "String",
			userId: "String",
			role: "String",
			createdAt: "DateTime",
		},
		refs: { bookId: "BudgetBook", userId: "User" },
	},
	BookPeriod: {
		table: "book_period",
		owner: "book",
		key: ["id"],
		columns: {
			id: "String",
			bookId: "String",
			fromMonth: "Int",
			startDay: "Int",
			rateType: "String",
			createdAt: "DateTime",
		},
		refs: { bookId: "BudgetBook" },
	},
	EnvelopeGroup: {
		table: "envelope_group",
		owner: "book",
		key: ["id"],
		columns: {
			id: "String",
			bookId: "String",
			name: "String",
			sortOrder: "Int",
			role: "String?",
			targetKind: "String",
			targetValue: "Decimal(19,8)?",
			mainEnvelopeId: "String?",
			archivedAt: "DateTime?",
			createdAt: "DateTime",
			updatedAt: "DateTime",
		},
		refs: { bookId: "BudgetBook", mainEnvelopeId: "Envelope" },
	},
	Envelope: {
		table: "envelope",
		owner: "book",
		key: ["id"],
		columns: {
			id: "String",
			bookId: "String",
			groupId: "String?",
			name: "String",
			icon: "String?",
			color: "String?",
			kind: "String",
			sortOrder: "Int",
			targetAmount: "Decimal(19,8)?",
			targetMode: "String",
			targetCadence: "String",
			targetMonthlyAmount: "Decimal(19,8)?",
			targetCurrency: "String?",
			targetDueDate: "Date?",
			targetRepeat: "String?",
			targetStartMonth: "Int?",
			targetTemplateId: "String?",
			targetLiabilityId: "String?",
			leftoverRule: "String",
			leftoverSweepToId: "String?",
			wealthAccountId: "String?",
			wealthDedicated: "Boolean",
			limitUndo: "Json?",
			archivedAt: "DateTime?",
			version: "Int",
			createdAt: "DateTime",
			updatedAt: "DateTime",
		},
		refs: {
			bookId: "BudgetBook",
			groupId: "EnvelopeGroup",
			targetTemplateId: "RecurringTemplate",
			targetLiabilityId: "AssetAccount",
			wealthAccountId: "AssetAccount",
			leftoverSweepToId: "Envelope",
		},
	},
	EnvelopeCategory: {
		table: "envelope_category",
		owner: "book",
		key: ["id"],
		columns: {
			id: "String",
			bookId: "String",
			envelopeId: "String",
			categoryId: "String",
			createdAt: "DateTime",
		},
		refs: {
			bookId: "BudgetBook",
			envelopeId: "Envelope",
			categoryId: "Category",
		},
	},
	BudgetMovement: {
		table: "budget_movement",
		owner: "book",
		key: ["id"],
		columns: {
			id: "String",
			bookId: "String",
			month: "Int",
			fromEnvelopeId: "String?",
			toEnvelopeId: "String?",
			amount: "Decimal(19,8)",
			kind: "String",
			batchId: "String?",
			revertsId: "String?",
			sourceExpenseId: "String?",
			ruleId: "String?",
			note: "String?",
			actorUserId: "String",
			createdAt: "DateTime",
		},
		refs: {
			bookId: "BudgetBook",
			fromEnvelopeId: "Envelope",
			toEnvelopeId: "Envelope",
			revertsId: "BudgetMovement",
			sourceExpenseId: "Expense",
		},
	},
	MonthClose: {
		table: "month_close",
		owner: "book",
		key: ["id"],
		columns: {
			id: "String",
			bookId: "String",
			month: "Int",
			mode: "String",
			closedAt: "DateTime",
			revision: "Int",
			summary: "Json",
			acknowledgedAt: "DateTime?",
			ackRevision: "Int?",
			checkpoint: "Json?",
			recalc: "Json?",
			lateEntries: "Int",
		},
		refs: { bookId: "BudgetBook" },
	},
	BudgetRowValue: {
		table: "budget_row_value",
		owner: "book",
		key: ["bookId", "key"],
		columns: {
			bookId: "String",
			key: "String",
			minor: "BigInt",
			rateDate: "Date?",
			approximate: "Boolean",
			createdAt: "DateTime",
		},
		refs: { bookId: "BudgetBook" },
	},
	BudgetDraft: {
		table: "budget_draft",
		owner: "book",
		key: ["id"],
		columns: {
			id: "String",
			bookId: "String",
			month: "Int",
			kind: "String",
			status: "String",
			lines: "Json",
			moves: "Json",
			expectedIn: "Json",
			pretend: "Json",
			appliedAt: "DateTime?",
			supersedesId: "String?",
			fundedBatchId: "String?",
			createdById: "String",
			createdAt: "DateTime",
			updatedAt: "DateTime",
		},
		refs: { bookId: "BudgetBook" },
	},
	IncomeRule: {
		table: "income_rule",
		owner: "book",
		key: ["id"],
		columns: {
			id: "String",
			bookId: "String",
			sortOrder: "Int",
			name: "String",
			matchKind: "String",
			matchValue: "String?",
			matchTitle: "String?",
			action: "String",
			value: "Decimal(19,8)?",
			envelopeId: "String",
			active: "Boolean",
			archivedAt: "DateTime?",
			createdAt: "DateTime",
			updatedAt: "DateTime",
		},
		refs: { bookId: "BudgetBook", envelopeId: "Envelope" },
	},
	IncomeRuleRun: {
		table: "income_rule_run",
		owner: "book",
		key: ["expenseId"],
		columns: {
			expenseId: "String",
			bookId: "String",
			batchId: "String?",
			skipped: "Boolean",
			record: "Json",
			fingerprint: "String",
			createdAt: "DateTime",
			updatedAt: "DateTime",
		},
		refs: { bookId: "BudgetBook" },
	},
	PayoffPlan: {
		table: "payoff_plan",
		owner: "book",
		key: ["id"],
		columns: {
			id: "String",
			bookId: "String",
			strategy: "String",
			extraMonthly: "Decimal(19,8)",
			customOrder: "Json",
			envelopeId: "String?",
			undo: "Json?",
			createdAt: "DateTime",
			updatedAt: "DateTime",
		},
		refs: { bookId: "BudgetBook", envelopeId: "Envelope" },
	},
	WealthTransfer: {
		table: "wealth_transfer",
		owner: "book",
		key: ["id"],
		columns: {
			id: "String",
			bookId: "String",
			direction: "String",
			envelopeId: "String?",
			transferId: "String?",
			sourceExpenseId: "String?",
			assetAccountId: "String?",
			countOnly: "Boolean",
			date: "Date",
			amount: "Decimal(19,8)",
			note: "String?",
			actorUserId: "String",
			createdAt: "DateTime",
		},
		refs: {
			bookId: "BudgetBook",
			envelopeId: "Envelope",
			transferId: "Transfer",
			sourceExpenseId: "Expense",
			assetAccountId: "AssetAccount",
		},
	},
	EnvelopeChange: {
		table: "envelope_change",
		owner: "book",
		key: ["id"],
		columns: {
			id: "String",
			bookId: "String",
			kind: "String",
			envelopeId: "String?",
			previousName: "String?",
			before: "Json",
			actorUserId: "String",
			createdAt: "DateTime",
			undoneAt: "DateTime?",
		},
		refs: { bookId: "BudgetBook" },
	},
	Budget: {
		table: "budget",
		owner: "user",
		key: ["id"],
		columns: {
			id: "String",
			amount: "Decimal(10,2)",
			currency: "String",
			period: "DateTime",
			isRollover: "Boolean",
			rolloverAmount: "Decimal(10,2)",
			pegToActual: "Boolean",
			type: "String",
			createdAt: "DateTime",
			updatedAt: "DateTime",
			userId: "String",
			categoryId: "String?",
		},
		refs: { userId: "User", categoryId: "Category" },
	},
	AnalyticsCategoryPreference: {
		table: "analytics_category_preference",
		owner: "user",
		key: ["id"],
		columns: {
			id: "String",
			userId: "String",
			categoryId: "String",
			isFlexible: "Boolean",
		},
		refs: { userId: "User", categoryId: "Category" },
	},
	UserPageSetting: {
		table: "user_page_setting",
		owner: "user",
		key: ["id"],
		columns: {
			id: "String",
			userId: "String",
			page: "String",
			settings: "Json",
		},
		refs: { userId: "User" },
		plainRows: {
			column: "page",
			value: "PROFILE",
			why: "The profile page background: display only, shown on the public profile, and its routes stay open to a protected account",
		},
	},
	ExchangeRateFavorite: {
		table: "exchange_rate_favorite",
		owner: "user",
		key: ["id"],
		columns: {
			id: "String",
			userId: "String",
			exchangeRateId: "String",
			order: "Int",
			createdAt: "DateTime",
		},
		refs: { exchangeRateId: "ExchangeRate", userId: "User" },
	},
	NeedsYouSnooze: {
		table: "needs_you_snooze",
		owner: "user",
		key: ["id"],
		columns: {
			id: "String",
			userId: "String",
			itemId: "String",
			until: "DateTime",
			createdAt: "DateTime",
			updatedAt: "DateTime",
		},
		refs: { userId: "User" },
	},
} as const satisfies Record<string, SealedTable>;

export type SealedModel = keyof typeof SEALED_TABLES;

/**
 * Which rows of a table that stays have a record:
 * - `self`: the person's own user row, always.
 * - `link`: a row whose one reference names a category or envelope of theirs.
 * - `member`: the person's own membership, when a column is not its `cleared`
 *   value. No record means every column has that value.
 */
export type SealedColumnsRows = "self" | "link" | "member";

export interface SealedColumns {
	readonly table: string;
	readonly key: readonly ["id"];
	readonly rows: SealedColumnsRows;
	/** The key and the columns that move into the vault. */
	readonly columns: Readonly<Record<string, ColumnType>>;
	readonly refs: Readonly<Record<string, string>>;
	/** What each sealed column holds on the server while protection is on. */
	readonly cleared: Readonly<Record<string, string | boolean | null>>;
	readonly why: string;
}

/**
 * Personal columns of rows that stay: the person's own settings on the user
 * row, and their own choices about a shared cost or project. A column only its
 * own person sets, for themselves, belongs here even on a shared row, and so
 * does one a check ties to a sealed column.
 */
export const SEALED_COLUMNS = {
	User: {
		table: "user",
		key: ["id"],
		rows: "self",
		columns: {
			id: "String",
			monthlyIncome: "Decimal(10,2)?",
			monthlyIncomeCurrency: "String",
			defaultAccounts: "Json?",
		},
		refs: {},
		cleared: {
			monthlyIncome: null,
			monthlyIncomeCurrency: "USD",
			defaultAccounts: null,
		},
		why: "Income and the ids of accounts. The currency travels with the amount, so an income is never read in another one",
	},
	SharedTransaction: {
		table: "shared_transaction",
		key: ["id"],
		rows: "link",
		columns: { id: "String", categoryId: "String?" },
		refs: { categoryId: "Category" },
		cleared: { categoryId: null },
		why: "The category a shared expense is filed under is its owner's own",
	},
	SplitParticipant: {
		table: "split_participant",
		key: ["id"],
		rows: "link",
		columns: {
			id: "String",
			categoryId: "String?",
			categorySource: "String?",
		},
		refs: { categoryId: "Category" },
		cleared: { categoryId: null, categorySource: null },
		why: "The person's own category for their share, and where it came from",
	},
	ProjectParticipant: {
		table: "project_participant",
		key: ["id"],
		rows: "member",
		columns: {
			id: "String",
			budgetRouting: "String",
			budgetEnvelopeId: "String?",
			excludeFromAnalytics: "Boolean",
		},
		refs: { budgetEnvelopeId: "Envelope" },
		cleared: {
			budgetRouting: "CATEGORY",
			budgetEnvelopeId: null,
			excludeFromAnalytics: false,
		},
		why: "How the person's own budget and reports count a project. A check ties the envelope to the routing, so they move together",
	},
	Settlement: {
		table: "settlement",
		key: ["id"],
		rows: "link",
		columns: { id: "String", forgiveEnvelopeId: "String?" },
		refs: { forgiveEnvelopeId: "Envelope" },
		cleared: { forgiveEnvelopeId: null },
		why: "The envelope a forgiven balance is charged to",
	},
} as const satisfies Record<string, SealedColumns>;

export type SealedColumnsModel = keyof typeof SEALED_COLUMNS;

export interface SealedFile {
	readonly key: readonly string[];
	readonly columns: Readonly<Record<string, ColumnType>>;
	readonly refs: Readonly<Record<string, string>>;
	readonly why: string;
}

export const SEALED_FILES = {
	AccountPicture: {
		key: ["accountId"],
		/** The stored picture's bytes (webp), base64 with padding. */
		columns: { accountId: "String", image: "Base64" },
		refs: { accountId: "AssetAccount" },
		why: "The uploaded picture of an account whose `iconKind` is IMAGE. The account's `iconValue` is null in its record: the path is the server's, and turning off stores the picture again under a new one",
	},
} as const satisfies Record<string, SealedFile>;

export type SealedFileModel = keyof typeof SEALED_FILES;

/** Every model a sealed record can hold. */
export type RecordModel = SealedModel | SealedColumnsModel | SealedFileModel;

export const SEALED_MODELS = Object.keys(SEALED_TABLES) as SealedModel[];
export const SEALED_COLUMNS_MODELS = Object.keys(
	SEALED_COLUMNS,
) as SealedColumnsModel[];
export const SEALED_FILE_MODELS = Object.keys(
	SEALED_FILES,
) as SealedFileModel[];
/** Every model a sealed record can hold, whole rows first. */
export const RECORD_MODELS: readonly RecordModel[] = [
	...SEALED_MODELS,
	...SEALED_COLUMNS_MODELS,
	...SEALED_FILE_MODELS,
];

export const isRecordModel = (name: string): name is RecordModel =>
	Object.hasOwn(SEALED_TABLES, name) ||
	Object.hasOwn(SEALED_COLUMNS, name) ||
	Object.hasOwn(SEALED_FILES, name);

/** The entry of a model, with the literal types widened. */
export function recordSpec(
	model: RecordModel,
): Pick<SealedTable, "key" | "columns" | "refs"> {
	if (Object.hasOwn(SEALED_TABLES, model))
		return SEALED_TABLES[model as SealedModel];
	return Object.hasOwn(SEALED_COLUMNS, model)
		? SEALED_COLUMNS[model as SealedColumnsModel]
		: SEALED_FILES[model as SealedFileModel];
}
