/**
 * What the Wealth dashboard history (wealth.service.ts) adds on top of its
 * snapshots once money moves link to accounts: the legs a snapshot does not
 * already include (domain accounts/series.ts rule) and dated rate type switches
 * (D3). With no legs and no switches it adds nothing, so the history of a
 * user who never moved money is exactly what it was.
 */

import { balanceEffect } from "@retrospend/domain/accounts/places";
import { dayOf } from "@retrospend/domain/accounts/series";
import { type Decimal, dec } from "@retrospend/domain/precise-decimal";
import type { AssetType, PrismaClient } from "~prisma";

interface Held {
	readonly date: Date;
	readonly recordedAt: Date;
}

export interface DashboardLegs {
	/** Days with a leg, so the chart has a point there. */
	readonly days: readonly string[];
	/** Stored-balance change of the legs on top of `held` by the end of `day`. */
	onTop(
		accountId: string,
		type: AssetType,
		held: Held | null,
		day: string,
	): Decimal;
	/** The switched rate type in force on `day` (before the first, the type it replaced); undefined without switches. */
	typeOn(accountId: string, day: string): string | null | undefined;
}

export async function loadDashboardLegs(
	db: PrismaClient,
	userId: string,
): Promise<DashboardLegs> {
	const [legs, switches] = await Promise.all([
		db.accountLeg.findMany({
			where: {
				userId,
				accountId: { not: null },
				source: { not: "BALANCE_UPDATE" },
			},
			select: { accountId: true, amount: true, date: true, createdAt: true },
			orderBy: [{ date: "asc" }, { id: "asc" }],
		}),
		db.assetRateType.findMany({
			where: { userId },
			select: { accountId: true, from: true, type: true, previousType: true },
			orderBy: [{ from: "asc" }, { createdAt: "asc" }, { id: "asc" }],
		}),
	]);
	// Each leg's day is worked out once, and legs are grouped by account
	// (still oldest first), so a day's sum walks only that account's legs.
	const byAccount = new Map<
		string,
		{ day: string; leg: (typeof legs)[number] }[]
	>();
	for (const leg of legs) {
		if (!leg.accountId) continue;
		const own = byAccount.get(leg.accountId) ?? [];
		own.push({ day: dayOf(leg.date), leg });
		byAccount.set(leg.accountId, own);
	}
	return {
		days: [
			...new Set([...byAccount.values()].flatMap((l) => l.map((x) => x.day))),
		],
		onTop(accountId, type, held, day) {
			const heldDay = held ? dayOf(held.date) : "";
			let sum = dec(0);
			for (const { day: legDay, leg } of byAccount.get(accountId) ?? []) {
				if (legDay > day) break;
				if (held && legDay <= heldDay && leg.createdAt <= held.recordedAt)
					continue;
				sum = sum.add(balanceEffect(type, dec(leg.amount.toString())));
			}
			return sum;
		},
		typeOn(accountId, day) {
			const own = switches.filter((s) => s.accountId === accountId);
			let found: string | null | undefined;
			for (const s of own) {
				if (dayOf(s.from) <= day) found = s.type;
			}
			// Before the first switch: the type it replaced (domain accounts/series.ts typeOn).
			return found === undefined && own[0] ? own[0].previousType : found;
		},
	};
}
