/**
 * The shared rows a phone keeps beside its own opened ones
 * (e2ee-plan-2026-12-24, part 5): what GET /sync/shared-rows sends, table by
 * table, in the wire form of row-wire.ts. The server's own code runs over them
 * on the phone and gives the same owed, own shares and budget.
 *
 * Every column of these tables (KEPT_TABLES in inventory-plain.ts) is in one
 * of four places, and shared-rows.test.ts fails on one that is in none:
 * - `columns`: sent on every row.
 * - `own`: sent only on the caller's own row (their user row, their share,
 *   their membership) and left out of everyone else's.
 * - `hidden`: null on every row, with the reason.
 * - a column of SEALED_COLUMNS: null on every row, the caller's included. The
 *   person's own links are a sealed record, laid over these rows by
 *   shared-links.ts.
 */
import { type ColumnType, SEALED_COLUMNS } from "./inventory";
import { type WireRow, wireColumns } from "./row-wire";

export interface SharedRowTable {
	readonly columns: Readonly<Record<string, ColumnType>>;
	readonly own?: Readonly<Record<string, ColumnType>>;
	readonly hidden?: Readonly<Record<string, string>>;
	/**
	 * What a phone stores in a required column it was not sent, because its
	 * tables take no missing value (completeRow). Never on the wire. The
	 * column's default, or an empty value when it has none.
	 */
	readonly fill?: WireRow;
}

const NO_TIME = "1970-01-01T00:00:00.000Z";

const CONTACT = "Contact details: no figure reads them";
const ACCOUNT = "Sign-in and account administration: no figure reads it";
const GUEST_ACCESS = "Lets its holder act as the guest or join the project";

export const SHARED_ROW_TABLES = {
	User: {
		columns: {
			id: "String",
			name: "String",
			username: "String",
			image: "String?",
			avatarPath: "String?",
		},
		own: {
			emailVerified: "Boolean",
			homeCurrency: "String",
			categoryClickBehavior: "String",
			createdAt: "DateTime",
			updatedAt: "DateTime",
			defaultCurrency: "String",
			currencySymbolStyle: "String",
			smartCurrencyFormatting: "Boolean",
			defaultPrivacyMode: "Boolean",
			autoAcceptSplits: "Boolean",
			fiscalMonthStartDay: "Int",
			defaultExpenseDateBehavior: "String",
			defaultRateTypes: "Json",
			timeZone: "String?",
			numberFormat: "String?",
			language: "String",
		},
		hidden: {
			email: CONTACT,
			role: ACCOUNT,
			isActive: ACCOUNT,
			twoFactorEnabled: ACCOUNT,
			aiMode: ACCOUNT,
			externalAiAllowed: ACCOUNT,
			aiImportEnabled: ACCOUNT,
			dataKeySince: ACCOUNT,
			protectionState: ACCOUNT,
			lastUsernameChangeAt: ACCOUNT,
			pendingEmail: CONTACT,
			pendingEmailToken: ACCOUNT,
			pendingEmailExpiresAt: ACCOUNT,
			consentedAt: ACCOUNT,
			consentVersion: ACCOUNT,
			consentIp: ACCOUNT,
		},
		fill: {
			email: "",
			emailVerified: false,
			homeCurrency: "USD",
			categoryClickBehavior: "toggle",
			role: "USER",
			isActive: true,
			createdAt: NO_TIME,
			updatedAt: NO_TIME,
			defaultCurrency: "USD",
			currencySymbolStyle: "standard",
			smartCurrencyFormatting: true,
			defaultPrivacyMode: false,
			autoAcceptSplits: true,
			fiscalMonthStartDay: 1,
			defaultExpenseDateBehavior: "TODAY",
			defaultRateTypes: {},
			language: "en",
			aiMode: "LOCAL",
			aiImportEnabled: false,
			// Every row on the phone is open, so the server's code that runs there
			// answers as for an account whose personal rows it can read.
			protectionState: "OFF",
		},
	},
	ShadowProfile: {
		columns: {
			id: "String",
			createdById: "String",
			name: "String",
			claimedById: "String?",
			claimedAt: "DateTime?",
			createdAt: "DateTime",
			updatedAt: "DateTime",
		},
		hidden: { email: CONTACT, emailHash: CONTACT, phone: CONTACT },
	},
	GuestSession: {
		columns: {
			id: "String",
			name: "String",
			projectId: "String",
			createdAt: "DateTime",
		},
		hidden: {
			email: CONTACT,
			emailHash: CONTACT,
			magicLinkId: GUEST_ACCESS,
			sessionToken: GUEST_ACCESS,
			lastActiveAt: "When someone else last used the app",
		},
		fill: {
			email: "",
			magicLinkId: "",
			sessionToken: "",
			lastActiveAt: NO_TIME,
		},
	},
	Project: {
		columns: {
			id: "String",
			name: "String",
			description: "String?",
			budgetAmount: "Decimal(19,8)?",
			budgetCurrency: "String?",
			primaryCurrency: "String",
			createdById: "String",
			visibility: "String",
			status: "String",
			billingCycleLength: "String?",
			billingCycleDays: "Int?",
			billingAutoClose: "Boolean",
			billingCloseReminderDays: "Int",
			billingClosePermission: "String",
			autoAcceptSplits: "Boolean",
			createdAt: "DateTime",
			updatedAt: "DateTime",
			imagePath: "String?",
		},
	},
	ProjectParticipant: {
		columns: {
			id: "String",
			projectId: "String",
			participantType: "String",
			participantId: "String",
			role: "String",
			joinedAt: "DateTime",
			joinedOn: "Date?",
			leftOn: "Date?",
		},
		own: { excludeFromAnalytics: "Boolean", budgetRouting: "String" },
		fill: { excludeFromAnalytics: false, budgetRouting: "CATEGORY" },
	},
	BillingPeriod: {
		columns: {
			id: "String",
			projectId: "String",
			label: "String",
			startDate: "DateTime",
			endDate: "DateTime",
			status: "String",
			closedById: "String?",
			closedAt: "DateTime?",
			settledAt: "DateTime?",
			createdAt: "DateTime",
		},
	},
	SharedTransaction: {
		columns: {
			id: "String",
			description: "String",
			amount: "Decimal(19,8)",
			currency: "String",
			date: "DateTime",
			splitMode: "String",
			exchangeRate: "Decimal(18,6)?",
			notes: "String?",
			isLocked: "Boolean",
			lockedByPaymentId: "String?",
			correctsId: "String?",
			paidByType: "String",
			paidById: "String",
			createdByType: "String",
			createdById: "String",
			projectId: "String?",
			billingPeriodId: "String?",
			createdAt: "DateTime",
			updatedAt: "DateTime",
		},
		hidden: { receiptUrl: "No read of the app shows it" },
	},
	SplitParticipant: {
		columns: {
			id: "String",
			transactionId: "String",
			participantType: "String",
			participantId: "String",
			shareAmount: "Decimal(19,8)",
			sharePercentage: "Decimal(7,4)?",
			shareUnits: "Int?",
			verificationStatus: "String",
			verifiedAt: "DateTime?",
			rejectionReason: "String?",
			createdAt: "DateTime",
			updatedAt: "DateTime",
		},
		own: { hasUnseenChanges: "Boolean" },
		fill: { hasUnseenChanges: false },
	},
	Payment: {
		columns: {
			id: "String",
			payerType: "String",
			payerId: "String",
			payeeType: "String",
			payeeId: "String",
			amount: "Decimal(19,8)",
			currency: "String",
			rateType: "String?",
			rate: "Decimal(30,12)?",
			rateCurrency: "String?",
			paymentMethod: "String?",
			paidOn: "Date",
			note: "String?",
			recordedByType: "String",
			recordedById: "String",
			status: "String",
			createdAt: "DateTime",
			updatedAt: "DateTime",
		},
	},
	Settlement: {
		columns: {
			id: "String",
			fromParticipantType: "String",
			fromParticipantId: "String",
			toParticipantType: "String",
			toParticipantId: "String",
			amount: "Decimal(19,8)",
			currency: "String",
			convertedAmount: "Decimal(19,8)?",
			convertedCurrency: "String?",
			exchangeRateUsed: "Decimal(18,6)?",
			paymentMethod: "String?",
			billingPeriodId: "String?",
			status: "String",
			confirmedByPayer: "Boolean",
			confirmedByPayee: "Boolean",
			note: "String?",
			initiatedAt: "DateTime",
			settledAt: "DateTime?",
			rejectedAt: "DateTime?",
			rejectedReason: "String?",
			reminderSentAt: "DateTime?",
			reminderCount: "Int",
			autoConfirmedReason: "String?",
			projectId: "String?",
			paymentGroupId: "String?",
			isOffset: "Boolean",
			kind: "String",
			rateType: "String?",
		},
	},
	FixRequest: {
		columns: {
			id: "String",
			transactionId: "String",
			requestedByType: "String",
			requestedById: "String",
			askedType: "String",
			askedId: "String",
			message: "String?",
			reply: "String?",
			status: "String",
			createdAt: "DateTime",
			updatedAt: "DateTime",
			answeredAt: "DateTime?",
			fixedById: "String?",
		},
	},
} as const satisfies Record<string, SharedRowTable>;

export type SharedRowModel = keyof typeof SHARED_ROW_TABLES;

/** In an order where a row comes after most rows it names. */
export const SHARED_ROW_MODELS = Object.keys(SHARED_ROW_TABLES) as [
	SharedRowModel,
	...SharedRowModel[],
];

export interface SharedRow {
	table: SharedRowModel;
	row: WireRow;
}

export const sharedRowSpec = (model: SharedRowModel): SharedRowTable =>
	SHARED_ROW_TABLES[model];

/** The columns that are null on every row of a table: the hidden ones and the sealed links. */
export function nullColumnsOf(model: SharedRowModel): string[] {
	const links: Readonly<Record<string, { cleared: object }>> = SEALED_COLUMNS;
	return [
		...Object.keys(sharedRowSpec(model).hidden ?? {}),
		...Object.keys(links[model]?.cleared ?? {}),
	];
}

/** Every column the server may read to build a row: never a hidden one. */
export function readColumnsOf(model: SharedRowModel): string[] {
	const spec = sharedRowSpec(model);
	return [...Object.keys(spec.columns), ...Object.keys(spec.own ?? {})];
}

/** The wire form of one stored shared row; `own` says whether it is the caller's own. */
export function toSharedRow(
	model: SharedRowModel,
	row: Readonly<Record<string, unknown>>,
	own: boolean,
): SharedRow {
	const spec = sharedRowSpec(model);
	return {
		table: model,
		row: {
			...wireColumns(model, { ...spec.columns, ...(own && spec.own) }, row),
			...Object.fromEntries(nullColumnsOf(model).map((c) => [c, null])),
		},
	};
}

/**
 * A received row with every column of its table: what was sent, else the
 * table's `fill`, else null. The sealed links are laid over it by
 * shared-links.ts, the one caller.
 */
export function completeRow(
	model: SharedRowModel,
	row: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
	const fill = sharedRowSpec(model).fill ?? {};
	return Object.fromEntries(
		[...readColumnsOf(model), ...nullColumnsOf(model)].map((column) => [
			column,
			row[column] ?? fill[column] ?? null,
		]),
	);
}
