/**
 * Shared Expense Integration
 *
 * Provides helper functions for integrating shared expense data into
 * personal finance views (transactions, budgets, stats, wealth).
 *
 * IMPORTANT: These functions return the CURRENT USER'S SHARE only,
 * never the full transaction amount.
 */
import { USD } from "@retrospend/domain/money";
import { computeAmountInUSDDec } from "@retrospend/domain/money-dec";
import { dec, toFloat } from "@retrospend/domain/precise-decimal";
import {
	countsAsShare,
	priceShare,
	shareRateOf,
} from "@retrospend/domain/spent";
import type { Prisma, PrismaClient } from "~prisma";
import { findExchangeRatesForDates } from "../exchange-rates";
import { guestNameOf } from "./deleted-sentinels";
import type { RateCache } from "./rate-cache";
import { COUNTED_SHARE } from "./shared-expenses/balance";
import {
	buildCallerRoleMap,
	deriveCanModify,
} from "./shared-expenses/project-permissions";

type AppDb = PrismaClient | Prisma.TransactionClient;

/**
 * Fetches project IDs that the user has marked as excluded from analytics.
 */
export async function getExcludedProjectIds(
	db: AppDb,
	userId: string,
): Promise<string[]> {
	const excluded = await (db as PrismaClient).projectParticipant.findMany({
		where: {
			participantType: "user",
			participantId: userId,
			excludeFromAnalytics: true,
		},
		select: { projectId: true },
	});
	return excluded.map((e) => e.projectId);
}

/**
 * Which participations are the user's own. The one access fragment of every
 * Prisma reader of a user's shares (the device snapshot, the spending shares,
 * the list), so the device's input set and the server's candidates are one
 * query. The expense list's raw SQL (SHARED_JOIN in expense-list/query-parts.ts)
 * repeats it by hand, an accepted copy (a list, not a figure): change both
 * together. It holds no counting rule: that is countsAsShare, in memory.
 */
export function ownParticipationWhere(userId: string) {
	return {
		participantType: "user",
		participantId: userId,
	} as const satisfies Prisma.SplitParticipantWhereInput;
}

/**
 * Builds a Prisma WHERE filter that excludes transactions from specific
 * projects: the transactions list's filter, and the share reader's pre-filter
 * (countsAsShare decides; this only keeps hidden projects' rows from loading).
 */
function excludedProjectFilter(
	excludedProjectIds?: string[],
): Prisma.SharedTransactionWhereInput | undefined {
	if (!excludedProjectIds || excludedProjectIds.length === 0) return undefined;
	return {
		OR: [{ projectId: null }, { projectId: { notIn: excludedProjectIds } }],
	};
}

type ShareRateSource = {
	currency: string;
	date: Date;
	exchangeRate: Prisma.Decimal | number | null;
};

/**
 * Rate for each shared expense: the one captured when it was saved, else the
 * nearest table rate for its own date (never today's rate for a past month,
 * never 1). Null only for a currency with no rate at all.
 */
export async function shareRateResolver(db: AppDb, rows: ShareRateSource[]) {
	const lookup = await findExchangeRatesForDates(
		db,
		rows
			.filter((r) => r.exchangeRate === null && r.currency !== USD)
			.map((r) => r.currency),
	);
	// The pick is shared with the device (shareRateOf), so both price a share alike.
	return shareRateOf(lookup);
}

/**
 * The category of a shared expense as `userId` may use it. A category belongs
 * to whoever created the expense (budget D19): another participant's budgets
 * and breakdowns cannot use it, so for them the share is uncategorized. The one
 * rule behind every reader of a share's category, including GET /sync/shares.
 */
export function ownExpenseCategoryId(
	userId: string,
	transaction: {
		categoryId: string | null;
		category: { userId: string } | null;
	},
): string | null {
	return transaction.category?.userId === userId
		? transaction.categoryId
		: null;
}

/**
 * Represents a user's share of a shared expense, compatible with
 * the budget/stats aggregation format (same fields as personal expenses).
 */
export interface SharedExpenseShare {
	/** The stored amount as exact decimal text. */
	amount: string;
	currency: string;
	/**
	 * The rate the share converts at and its exact USD value, as decimal text,
	 * both from priceShare; null when the share's currency has no rate at all
	 * (unpriced: it counts in its own currency, and any total elsewhere names
	 * it as missing instead of counting it as 0 or 1).
	 */
	rate: string | null;
	amountInUSD: string | null;
	categoryId: string | null;
	date: Date;
}

/** Narrows shares to some projects, or to expenses that involve some people (Insights filters). */
export interface ShareNarrowing {
	projectIds?: readonly string[];
	/** Expenses where any of these people paid or hold a share. */
	withPeople?: readonly {
		participantType: "user" | "guest" | "shadow";
		participantId: string;
	}[];
}

function narrowingFilter(
	narrow: ShareNarrowing,
): Prisma.SharedTransactionWhereInput[] {
	const filters: Prisma.SharedTransactionWhereInput[] = [];
	if (narrow.projectIds)
		filters.push({ projectId: { in: [...narrow.projectIds] } });
	if (narrow.withPeople)
		filters.push({
			OR: narrow.withPeople.flatMap((p) => [
				{ splitParticipants: { some: { ...p } } },
				{ paidByType: p.participantType, paidById: p.participantId },
			]),
		});
	return filters;
}

/**
 * The participations that are the user's share of shared expenses: every
 * share except ones they rejected (pending shares count until answered),
 * in the date range, outside the excluded projects. The one definition both
 * the spending readers and the envelope budget read.
 *
 * SQL selects by access, date and the Insights narrowing, and pre-filters
 * with the rule's own constants (the uncounted statuses, the hidden project
 * ids passed in) so a heavy history is not loaded to be dropped; the
 * pre-filter only narrows. countsAsShare (the rule the device runs on its own
 * rows) is the authority: it then decides every row before any caller sees
 * the list.
 */
export async function shareParticipations(
	db: AppDb,
	userId: string,
	dateFilter?: { gte?: Date; lte?: Date },
	excludedProjectIds?: string[],
	narrow?: ShareNarrowing,
) {
	const whereTransaction: Prisma.SharedTransactionWhereInput = {
		...(dateFilter ? { date: dateFilter } : {}),
		...excludedProjectFilter(excludedProjectIds),
		...(narrow ? { AND: narrowingFilter(narrow) } : {}),
	};
	const rows = await (db as PrismaClient).splitParticipant.findMany({
		where: {
			...ownParticipationWhere(userId),
			...COUNTED_SHARE,
			transaction: whereTransaction,
		},
		select: {
			id: true,
			participantType: true,
			participantId: true,
			shareAmount: true,
			verificationStatus: true,
			// The participant's own category for the share (budget D19).
			categoryId: true,
			categorySource: true,
			transaction: {
				select: {
					id: true,
					currency: true,
					date: true,
					categoryId: true,
					exchangeRate: true,
					projectId: true,
					paidByType: true,
					paidById: true,
					category: { select: { userId: true } },
				},
			},
		},
	});
	const hidden = excludedProjectIds ?? [];
	return rows.filter((p) =>
		countsAsShare(
			{
				verificationStatus: p.verificationStatus,
				projectId: p.transaction.projectId,
			},
			hidden,
		),
	);
}

/**
 * Fetches the current user's shares of shared expenses for a date range.
 * Returns data in a format compatible with personal expense aggregation.
 *
 * Used by: budget service, stats service, dashboard
 */
export async function getSharedExpenseShares(
	db: AppDb,
	userId: string,
	dateFilter?: { gte?: Date; lte?: Date },
	// Kept for callers; rates are now resolved per transaction date in one
	// batched lookup instead of today's rate from the cache.
	_rateCache?: RateCache,
	excludedProjectIds?: string[],
	narrow?: ShareNarrowing,
): Promise<SharedExpenseShare[]> {
	const participations = await shareParticipations(
		db,
		userId,
		dateFilter,
		excludedProjectIds,
		narrow,
	);

	if (participations.length === 0) return [];

	const rateFor = await shareRateResolver(
		db,
		participations.map((p) => p.transaction),
	);

	return participations.map((p) => {
		const amount = dec(p.shareAmount).toFixed();
		const currency = p.transaction.currency;

		return {
			amount,
			currency,
			...priceShare(amount, currency, rateFor(p.transaction)),
			categoryId: ownExpenseCategoryId(userId, p.transaction),
			date: p.transaction.date,
		};
	});
}

/**
 * Full shared participation details for the transactions page.
 * Returns enriched records with payer info and participant count.
 */
export async function listSharedParticipationsForUser(
	db: AppDb,
	userId: string,
	excludedProjectIds?: string[],
) {
	const transactionFilter = excludedProjectFilter(excludedProjectIds);

	const participations = await (db as PrismaClient).splitParticipant.findMany({
		where: {
			...ownParticipationWhere(userId),
			...(transactionFilter ? { transaction: transactionFilter } : {}),
		},
		select: {
			shareAmount: true,
			verificationStatus: true,
			transaction: {
				select: {
					id: true,
					description: true,
					amount: true,
					currency: true,
					date: true,
					categoryId: true,
					exchangeRate: true,
					category: {
						select: { id: true, name: true, color: true, icon: true },
					},
					paidByType: true,
					paidById: true,
					projectId: true,
					createdByType: true,
					createdById: true,
					isLocked: true,
					splitParticipants: {
						select: {
							participantType: true,
							participantId: true,
							shareAmount: true,
						},
					},
				},
			},
		},
	});

	if (participations.length === 0) return [];

	// Batch-resolve all participant identities (payers + split participants)
	const allParticipantKeys = new Set<string>();
	const userIds = new Set<string>();
	const shadowIds = new Set<string>();
	const guestIds = new Set<string>();

	for (const p of participations) {
		const tx = p.transaction;
		// Payer
		const payerKey = `${tx.paidByType}:${tx.paidById}`;
		if (!allParticipantKeys.has(payerKey)) {
			allParticipantKeys.add(payerKey);
			if (tx.paidByType === "user") userIds.add(tx.paidById);
			else if (tx.paidByType === "shadow") shadowIds.add(tx.paidById);
			else if (tx.paidByType === "guest") guestIds.add(tx.paidById);
		}
		// Split participants
		for (const sp of tx.splitParticipants) {
			const spKey = `${sp.participantType}:${sp.participantId}`;
			if (!allParticipantKeys.has(spKey)) {
				allParticipantKeys.add(spKey);
				if (sp.participantType === "user") userIds.add(sp.participantId);
				else if (sp.participantType === "shadow")
					shadowIds.add(sp.participantId);
				else if (sp.participantType === "guest") guestIds.add(sp.participantId);
			}
		}
	}

	const [resolvedUsers, resolvedShadows, resolvedGuests] = await Promise.all([
		userIds.size > 0
			? (db as PrismaClient).user.findMany({
					where: { id: { in: [...userIds] } },
					select: { id: true, name: true, image: true, avatarPath: true },
				})
			: [],
		shadowIds.size > 0
			? (db as PrismaClient).shadowProfile.findMany({
					where: { id: { in: [...shadowIds] } },
					select: { id: true, name: true },
				})
			: [],
		guestIds.size > 0
			? (db as PrismaClient).guestSession.findMany({
					where: { id: { in: [...guestIds] } },
					select: { id: true, name: true },
				})
			: [],
	]);

	const nameMap = new Map<string, string>();
	const avatarMap = new Map<string, string | null>();
	for (const u of resolvedUsers) {
		nameMap.set(`user:${u.id}`, u.name ?? "Unknown");
		avatarMap.set(
			`user:${u.id}`,
			u.avatarPath ? `/api/images/${u.avatarPath}` : null,
		);
	}
	for (const s of resolvedShadows) nameMap.set(`shadow:${s.id}`, s.name);
	const guestById = new Map(resolvedGuests.map((g) => [g.id, g]));
	for (const id of guestIds)
		nameMap.set(`guest:${id}`, guestNameOf(guestById.get(id)));

	// Each share converts at its own transaction's rate.
	const rateFor = await shareRateResolver(
		db,
		participations.map((p) => p.transaction),
	);

	// Resolve project names in batch
	const projectIds = [
		...new Set(
			participations
				.map((p) => p.transaction.projectId)
				.filter((id): id is string => !!id),
		),
	];
	const projects =
		projectIds.length > 0
			? await (db as PrismaClient).project.findMany({
					where: { id: { in: projectIds } },
					select: { id: true, name: true },
				})
			: [];
	const projectMap = new Map(projects.map((p) => [p.id, p.name]));

	// Batch-fetch user's project roles for permission checks. ORGANIZER/EDITOR
	// get edit/delete on every project expense; CONTRIBUTOR only their own.
	const projectRoleMap = await buildCallerRoleMap(
		db,
		[{ participantType: "user", participantId: userId }],
		projectIds,
	);

	return participations.map((p) => {
		const tx = p.transaction;
		const shareAmount = dec(p.shareAmount);
		const currency = tx.currency;
		const rate = rateFor(tx);
		// The feed lists every share; one with no rate shows as "no rate"
		// (null, as for personal expenses) instead of failing the whole list.
		const amountInUSD =
			rate === null ? null : computeAmountInUSDDec(shareAmount, currency, rate);

		const payerKey = `${tx.paidByType}:${tx.paidById}`;
		const paidByName = nameMap.get(payerKey) ?? "Unknown";
		const paidByAvatarUrl = avatarMap.get(payerKey) ?? null;
		const participantCount = tx.splitParticipants.length;
		const iPayedThis = tx.paidByType === "user" && tx.paidById === userId;

		// Compute edit/delete permissions
		const isCreator = tx.createdByType === "user" && tx.createdById === userId;
		const canModify = deriveCanModify({
			isLocked: tx.isLocked,
			projectId: tx.projectId,
			isCreator,
			roleMap: projectRoleMap,
		});
		const canEdit = canModify;
		const canDelete = canModify;

		return {
			id: `shared:${tx.id}`,
			description: tx.description,
			amount: toFloat(shareAmount),
			currency,
			exchangeRate:
				currency === USD || rate === null || rate === undefined
					? null
					: toFloat(rate),
			amountInUSD: amountInUSD === null ? null : toFloat(amountInUSD),
			date: tx.date,
			categoryId: tx.categoryId,
			category: tx.category,
			source: "shared" as const,
			sharedContext: {
				totalAmount: toFloat(tx.amount),
				participantCount,
				paidByName,
				paidByAvatarUrl,
				paidByType: tx.paidByType,
				paidById: tx.paidById,
				iPayedThis,
				transactionId: tx.id,
				projectId: tx.projectId ?? undefined,
				projectName: tx.projectId
					? (projectMap.get(tx.projectId) ?? undefined)
					: undefined,
				canEdit,
				canDelete,
				isCreator,
				myVerificationStatus: p.verificationStatus,
				isLocked: tx.isLocked,
				splitParticipants: tx.splitParticipants.map((sp) => {
					const spKey = `${sp.participantType}:${sp.participantId}`;
					return {
						participantType: sp.participantType,
						participantId: sp.participantId,
						shareAmount: toFloat(sp.shareAmount),
						name: nameMap.get(spKey) ?? "Unknown",
						avatarUrl: avatarMap.get(spKey) ?? null,
					};
				}),
			},
		};
	});
}
