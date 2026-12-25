/**
 * What the Add family sheets read before anything is typed (one call):
 * the home currency, categories of both kinds with their tone, the recent
 * expense categories for the recents line, and the places money can go
 * (open accounts with their balance, the default account per currency).
 * Amounts are Money in minor units; the client only formats them.
 */

import {
	inBudget,
	isLiability,
	worthOf,
} from "@retrospend/domain/accounts/places";
import { categoryTone } from "@retrospend/domain/category-tone";
import { dec, toMinor } from "@retrospend/domain/envelope/units";
import { startOfWallDayIn, wallTime } from "@retrospend/domain/time-zone";
import { type AccountIcon, iconOf } from "~/lib/account-icons";
import type { Money } from "~/server/figures/registry";
import type { PrismaClient } from "~prisma";
import { defaultAccounts } from "../accounts/defaults";
import { ensureIncomeCategories } from "../money-in.service";
import { byUsageThenName, compareText } from "../text-order";

/** How far back "recent" reaches, and how many the recents line can show. */
const RECENT_DAYS = 45;
const RECENT_COUNT = 5;

export interface EntryCategory {
	readonly id: string;
	readonly name: string;
	readonly icon: string | null;
	/** --category-n token number. */
	readonly tone: number;
	readonly kind: "EXPENSE" | "INCOME";
	/** Expenses in it start excluded from spending. */
	readonly excludeByDefault: boolean;
}

export interface EntryPlace {
	readonly id: string;
	readonly name: string;
	readonly type: string;
	readonly currency: string;
	/** What it is worth to you: a debt is negative. */
	readonly balance: Money;
	/** "Part of my budget" (MONEY-MOVES §2.1), its default when unset. */
	readonly inBudget: boolean;
	readonly liability: boolean;
	/** The mark beside it; null keeps the flag of its currency. */
	readonly icon: AccountIcon | null;
}

export interface EntryCatalog {
	readonly homeCurrency: string;
	readonly categories: readonly EntryCategory[];
	readonly recentCategoryIds: readonly string[];
	readonly places: readonly EntryPlace[];
	/** Default account id per currency (Settings), only a prefill (N75). */
	readonly defaultAccounts: Readonly<Record<string, string>>;
}

/** Your expense categories used most in the last RECENT_DAYS, whole days in your zone, most used first. */
async function recentCategoryIds(
	db: PrismaClient,
	userId: string,
	timeZone: string,
) {
	const { year, month, day } = wallTime(new Date(), timeZone);
	const since = startOfWallDayIn(
		{ year, month, day: day - RECENT_DAYS },
		timeZone,
	);
	const rows = await db.expense.groupBy({
		by: ["categoryId"],
		where: {
			userId,
			direction: "OUT",
			isAmortizedChild: false,
			date: { gte: since },
			categoryId: { not: null },
		},
		_count: { _all: true },
		orderBy: [{ _count: { categoryId: "desc" } }, { categoryId: "asc" }],
		take: RECENT_COUNT,
	});
	return rows.flatMap((r) => (r.categoryId ? [r.categoryId] : []));
}

/**
 * Rows the database already ordered by `type` (an enum, so in declaration
 * order), by name within each type. The name is sorted here because it may
 * be ciphertext in the database (text-order.ts).
 */
function byTypeThenName<T extends { id: string; type: string; name: string }>(
	rows: readonly T[],
): T[] {
	const rank = new Map<string, number>();
	for (const r of rows) if (!rank.has(r.type)) rank.set(r.type, rank.size);
	return [...rows].sort(
		(a, b) =>
			(rank.get(a.type) as number) - (rank.get(b.type) as number) ||
			compareText(a.name, b.name) ||
			compareText(a.id, b.id),
	);
}

export async function entryCatalog(
	db: PrismaClient,
	userId: string,
	timeZone: string,
): Promise<EntryCatalog> {
	// Income categories exist from the first Add income on (same as income.add).
	await ensureIncomeCategories(db, userId);
	const [user, categories, recent, accounts, defaults] = await Promise.all([
		db.user.findUniqueOrThrow({
			where: { id: userId },
			select: { homeCurrency: true },
		}),
		db.category.findMany({
			where: { userId },
			select: {
				id: true,
				name: true,
				icon: true,
				color: true,
				kind: true,
				excludeByDefault: true,
				_count: { select: { expenses: true } },
			},
		}),
		recentCategoryIds(db, userId, timeZone),
		db.assetAccount.findMany({
			where: {
				userId,
				closedAt: null,
				type: { notIn: ["REAL_ESTATE", "VEHICLE"] },
			},
			orderBy: [{ type: "asc" }, { id: "asc" }],
			select: {
				id: true,
				name: true,
				type: true,
				currency: true,
				balance: true,
				inBudget: true,
				iconKind: true,
				iconValue: true,
			},
		}),
		defaultAccounts(db, userId),
	]);
	const home = user.homeCurrency;
	return {
		homeCurrency: home,
		// Most used first, then by name: the name is sorted here because it may be
		// ciphertext in the database (text-order.ts).
		categories: byUsageThenName(categories).map(({ color, _count, ...c }) => ({
			...c,
			tone: categoryTone(color),
		})),
		recentCategoryIds: recent,
		places: byTypeThenName(accounts).map((a) => ({
			id: a.id,
			name: a.name,
			type: a.type,
			currency: a.currency,
			balance: {
				minor: toMinor(worthOf(a.type, dec(a.balance.toString())), a.currency),
				currency: a.currency,
			},
			inBudget: inBudget(a, home),
			liability: isLiability(a.type),
			icon: iconOf(a),
		})),
		defaultAccounts: defaults,
	};
}
