import type { DecimalLike } from "@retrospend/domain/envelope/types";
import { dayKey } from "@retrospend/domain/time-zone";
import JSZip from "jszip";
import { generateCsv } from "~/lib/csv";
import type { PrismaClient } from "~prisma";
import { envelopeExportFiles } from "../envelope/envelope-export";
import { sortByText } from "../text-order";
import { exactCell } from "./amounts";

/**
 * A stored decimal as a spreadsheet number, exactly: a debt's "-150000.25"
 * stays a number (the formula guard would turn it into text) and a small
 * crypto balance reads "0.00000001", not "1e-8".
 */
const num = (value: DecimalLike | null | undefined) =>
	value == null ? "" : exactCell(value);

/**
 * Everything the account holds as one ZIP of CSV files (the full backup).
 * `timeZone` dates the file name, and an expense's day, in the user's zone
 * (undefined = server zone). `more`: files of the caller's own, by name.
 */
export async function exportAccountZip(
	db: PrismaClient,
	userId: string,
	timeZone?: string,
	more: Readonly<Record<string, string>> = {},
): Promise<{ bytes: Buffer; filename: string }> {
	const zip = new JSZip();
	for (const [name, content] of Object.entries(more)) zip.file(name, content);

	// 1. User Profile Data
	const user = await db.user.findUnique({
		where: { id: userId },
		select: {
			id: true,
			name: true,
			username: true,
			email: true,
			emailVerified: true,
			homeCurrency: true,
			categoryClickBehavior: true,
			role: true,
			isActive: true,
			createdAt: true,
			updatedAt: true,
			consentedAt: true,
			consentVersion: true,
		},
	});

	if (user) {
		const userHeader = [
			"id",
			"name",
			"username",
			"email",
			"emailVerified",
			"homeCurrency",
			"categoryClickBehavior",
			"role",
			"isActive",
			"createdAt",
			"updatedAt",
			"consentedAt",
			"consentVersion",
		];
		const userRow = [
			user.id,
			user.name,
			user.username,
			user.email,
			user.emailVerified,
			user.homeCurrency,
			user.categoryClickBehavior,
			user.role,
			user.isActive,
			user.createdAt,
			user.updatedAt,
			user.consentedAt ?? "",
			user.consentVersion ?? "",
		];
		zip.file("user_profile.csv", generateCsv(userHeader, [userRow]));
	}

	// 2. Categories
	// By name, sorted here: a name may be ciphertext in the database (text-order.ts).
	const categories = sortByText(
		await db.category.findMany({ where: { userId } }),
		(c) => c.name,
	);

	if (categories.length > 0) {
		const categoryHeader = ["id", "name", "color", "kind"];
		const categoryRows = categories.map((category) => [
			category.id,
			category.name,
			category.color,
			category.kind,
		]);
		zip.file("categories.csv", generateCsv(categoryHeader, categoryRows));
	}

	// 3. Expenses (cursor-based pagination to limit memory usage)
	const expenseHeader = [
		"id",
		"title",
		"amount",
		"currency",
		"exchangeRate",
		"amountInUSD",
		"date",
		"location",
		"description",
		"pricingSource",
		"status",
		"categoryId",
		"categoryName",
		"categoryColor",
		"excludeFromAnalytics",
		"createdAt",
		"updatedAt",
		// Money in (M1): without these an income row reads as spending.
		"direction",
		"entryKind",
		"inType",
		"amortizeMode",
	];
	const EXPENSE_BATCH_SIZE = 2000;
	const expenseRows: unknown[][] = [];
	let expenseCursor: string | undefined;
	let hasMoreExpenses = true;

	while (hasMoreExpenses) {
		const batch = await db.expense.findMany({
			where: { userId },
			orderBy: [{ date: "desc" }, { id: "asc" }],
			include: {
				category: {
					select: { id: true, name: true, color: true },
				},
			},
			take: EXPENSE_BATCH_SIZE,
			...(expenseCursor ? { skip: 1, cursor: { id: expenseCursor } } : {}),
		});

		for (const expense of batch) {
			expenseRows.push([
				expense.id,
				expense.title,
				num(expense.amount),
				expense.currency,
				num(expense.exchangeRate),
				num(expense.amountInUSD),
				// The day on the user's screen, not the UTC day.
				dayKey(expense.date, timeZone),
				expense.location,
				expense.description,
				expense.pricingSource,
				expense.status,
				expense.categoryId,
				expense.category?.name,
				expense.category?.color,
				expense.excludeFromAnalytics,
				expense.createdAt,
				expense.updatedAt,
				expense.direction,
				expense.entryKind,
				expense.inType,
				expense.amortizeMode,
			]);
		}

		hasMoreExpenses = batch.length === EXPENSE_BATCH_SIZE;
		if (batch.length > 0) {
			expenseCursor = batch[batch.length - 1]!.id;
		}
	}

	if (expenseRows.length > 0) {
		zip.file("expenses.csv", generateCsv(expenseHeader, expenseRows));
	}

	// 4. Asset Accounts (closed ones too: this is the full backup)
	const assets = await db.assetAccount.findMany({
		where: { userId },
		orderBy: { createdAt: "asc" },
	});

	if (assets.length > 0) {
		const assetHeader = [
			"id",
			"name",
			"type",
			"currency",
			"balance",
			"exchangeRate",
			"exchangeRateType",
			"isLiquid",
			"interestRate",
			"minimumPayment",
			"dueDate",
			"closedAt",
			"createdAt",
			"updatedAt",
		];
		const assetRows = assets.map((asset) => [
			asset.id,
			asset.name,
			asset.type,
			asset.currency,
			num(asset.balance),
			num(asset.exchangeRate),
			asset.exchangeRateType,
			asset.isLiquid,
			num(asset.interestRate),
			num(asset.minimumPayment),
			asset.dueDate,
			asset.closedAt,
			asset.createdAt,
			asset.updatedAt,
		]);
		zip.file("asset_accounts.csv", generateCsv(assetHeader, assetRows));
	}

	// 5. Asset Snapshots
	const snapshots = await db.assetSnapshot.findMany({
		where: {
			account: {
				userId,
			},
		},
		include: {
			account: {
				select: {
					id: true,
					name: true,
				},
			},
		},
		orderBy: [{ accountId: "asc" }, { date: "asc" }],
	});

	if (snapshots.length > 0) {
		const snapshotHeader = [
			"id",
			"accountId",
			"accountName",
			"date",
			"balance",
			"balanceInUSD",
			"currency",
			"type",
			"exchangeRateType",
		];
		const snapshotRows = snapshots.map((snapshot) => [
			snapshot.id,
			snapshot.accountId,
			snapshot.account.name,
			snapshot.date,
			num(snapshot.balance),
			num(snapshot.balanceInUSD),
			snapshot.currency,
			snapshot.type,
			snapshot.exchangeRateType,
		]);
		zip.file("asset_snapshots.csv", generateCsv(snapshotHeader, snapshotRows));
	}

	// 6. Favorite Exchange Rates
	const favorites = await db.exchangeRateFavorite.findMany({
		where: { userId },
		include: {
			exchangeRate: true,
		},
		orderBy: { order: "asc" },
	});

	if (favorites.length > 0) {
		const favoriteHeader = [
			"id",
			"exchangeRateId",
			"currency",
			"date",
			"type",
			"rate",
			"order",
			"createdAt",
		];
		const favoriteRows = favorites.map((favorite) => [
			favorite.id,
			favorite.exchangeRateId,
			favorite.exchangeRate.currency,
			favorite.exchangeRate.date,
			favorite.exchangeRate.type,
			num(favorite.exchangeRate.rate),
			favorite.order,
			favorite.createdAt,
		]);
		zip.file(
			"favorite_exchange_rates.csv",
			generateCsv(favoriteHeader, favoriteRows),
		);
	}

	// 7. Invite Codes
	const inviteCodes = await db.inviteCode.findMany({
		where: { createdById: userId },
	});

	if (inviteCodes.length > 0) {
		const inviteHeader = [
			"id",
			"code",
			"isActive",
			"usedAt",
			"expiresAt",
			"createdAt",
		];
		const inviteRows = inviteCodes.map((invite) => [
			invite.id,
			invite.code,
			invite.isActive,
			invite.usedAt,
			invite.expiresAt,
			invite.createdAt,
		]);
		zip.file("invite_codes.csv", generateCsv(inviteHeader, inviteRows));
	}

	// 8. Budgets
	const budgets = await db.budget.findMany({
		where: { userId },
		include: {
			category: {
				select: {
					name: true,
				},
			},
		},
		orderBy: [{ period: "desc" }, { categoryId: "asc" }],
	});

	if (budgets.length > 0) {
		const budgetHeader = [
			"id",
			"amount",
			"period",
			"isRollover",
			"rolloverAmount",
			"pegToActual",
			"categoryId",
			"categoryName",
			"createdAt",
			"updatedAt",
		];
		const budgetRows = budgets.map((budget) => [
			budget.id,
			num(budget.amount),
			budget.period,
			budget.isRollover,
			num(budget.rolloverAmount),
			budget.pegToActual,
			budget.categoryId,
			budget.category?.name,
			budget.createdAt,
			budget.updatedAt,
		]);
		zip.file("budgets.csv", generateCsv(budgetHeader, budgetRows));
	}

	// 8b. The envelope budget (envelopes, movements, rules, months). The old
	// budgets.csv above goes with the legacy table (M14).
	for (const file of await envelopeExportFiles(db, userId)) {
		zip.file(`envelope-budget/${file.name}`, file.content);
	}

	// 9. Recurring Templates
	const recurringTemplates = await db.recurringTemplate.findMany({
		where: { userId },
		include: { category: { select: { name: true } } },
		orderBy: { createdAt: "asc" },
	});

	if (recurringTemplates.length > 0) {
		const recurringHeader = [
			"id",
			"name",
			"amount",
			"currency",
			"frequency",
			"nextDueDate",
			"websiteUrl",
			"paymentSource",
			"autoPay",
			"isActive",
			"categoryId",
			"categoryName",
			"createdAt",
			"updatedAt",
		];
		const recurringRows = recurringTemplates.map((t) => [
			t.id,
			t.name,
			num(t.amount),
			t.currency,
			t.frequency,
			t.nextDueDate,
			t.websiteUrl ?? "",
			t.paymentSource ?? "",
			t.autoPay,
			t.isActive,
			t.categoryId ?? "",
			t.category?.name ?? "",
			t.createdAt,
			t.updatedAt,
		]);
		zip.file(
			"recurring_templates.csv",
			generateCsv(recurringHeader, recurringRows),
		);
	}

	// 10. Notification Preferences
	const notificationPrefs = await db.notificationPreference.findMany({
		where: { userId },
		orderBy: { type: "asc" },
	});

	if (notificationPrefs.length > 0) {
		const prefHeader = ["id", "type", "inApp", "push", "email", "digestMode"];
		const prefRows = notificationPrefs.map((p) => [
			p.id,
			p.type,
			p.inApp,
			p.push,
			p.email,
			p.digestMode,
		]);
		zip.file("notification_preferences.csv", generateCsv(prefHeader, prefRows));
	}

	return {
		bytes: await zip.generateAsync({ type: "nodebuffer" }),
		filename: `user-data-${dayKey(new Date(), timeZone)}.zip`,
	};
}
