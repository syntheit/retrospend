/**
 * An account's read view (MONEY-MOVES §4.6): its balance, how it is valued,
 * whether it is part of the budget, and its history of legs (income,
 * transfers, fees) and balance updates with their Not logged difference.
 */

import { inBudget } from "@retrospend/domain/accounts/places";
import { TRPCError } from "@trpc/server";
import { accountOf } from "~/features/wealth/server/view-model";
import type { WealthAccount } from "~/features/wealth/types";
import { userTransaction } from "~/server/db-tx";
import { WealthService } from "~/server/services/wealth.service";
import type { Prisma, PrismaClient } from "~prisma";
import { homeCurrencyOf } from "./ledger";

export async function accountViewIn(
	tx: Prisma.TransactionClient,
	userId: string,
	accountId: string,
) {
	const account = await tx.assetAccount.findFirst({
		where: { id: accountId, userId },
		include: {
			legs: {
				orderBy: [{ date: "desc" }, { createdAt: "desc" }, { id: "desc" }],
				take: 200,
			},
			rateTypes: {
				orderBy: [{ from: "asc" }, { createdAt: "asc" }, { id: "asc" }],
			},
		},
	});
	if (!account) {
		throw new TRPCError({ code: "NOT_FOUND", message: "Account not found" });
	}
	const home = await homeCurrencyOf(tx, userId);
	return {
		id: account.id,
		name: account.name,
		type: account.type,
		currency: account.currency,
		balance: account.balance.toString(),
		rateType: account.exchangeRateType,
		rateTypeHistory: account.rateTypes.map((r) => ({
			from: r.from.toISOString().slice(0, 10),
			type: r.type,
		})),
		inBudget: inBudget(account, home),
		countedUnits: account.countedUnits.toString(),
		closedAt: account.closedAt,
		legs: account.legs.map((leg) => ({
			id: leg.id,
			date: leg.date.toISOString().slice(0, 10),
			source: leg.source,
			amount: leg.amount.toString(),
			currency: leg.currency,
			transferId: leg.transferId,
			expenseId: leg.expenseId,
			/** A balance update's leg is its Not logged difference. */
			notLogged: leg.source === "BALANCE_UPDATE",
		})),
	};
}

export async function accountView(
	db: PrismaClient,
	userId: string,
	accountId: string,
) {
	return userTransaction(db, userId, (tx) =>
		accountViewIn(tx, userId, accountId),
	);
}

/** One open account as the Wealth page shows it; null when there is none. */
export async function accountRow(
	db: PrismaClient,
	userId: string,
	id: string,
): Promise<WealthAccount | null> {
	const { homeCurrency: home } = await db.user.findUniqueOrThrow({
		where: { id: userId },
		select: { homeCurrency: true },
	});
	const { assets } = await new WealthService(db).getDashboardSummary(
		userId,
		home,
	);
	const asset = assets.find((a) => a.id === id);
	if (!asset) return null;
	const { currency } = asset;
	const types = await db.exchangeRate.findMany({
		where: { currency },
		distinct: ["type"],
		orderBy: { type: "asc" },
		select: { type: true },
	});
	return accountOf(asset, {
		home,
		rateTypes: { [currency]: types.map((t) => t.type) },
	});
}
