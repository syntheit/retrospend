/**
 * Which old limits count: the ones set for this very month. The one owner of
 * that rule, for everything that asks whether old limits wait to move in (the
 * move itself, by script or first read, and the undo of a budget setup).
 *
 * It is what the old budget page did (0.4, budget.service.ts getBudgets): it
 * listed the rows of the month on screen and nothing else. A month never took
 * limits over from an earlier one; the page offered "Copy last month" instead,
 * and the dashboard counted no budget. So a person whose limits are all from
 * other months has no budget now, and must not get one back from a release.
 *
 * "This month" is the page's own first month: the fiscal month today falls in,
 * by the person's start day and zone.
 */
import { budgetMonthOf, isoDateIn } from "@retrospend/domain/envelope/months";
import type { MonthKey } from "@retrospend/domain/envelope/types";
import type { Prisma } from "~prisma";
import { userTimeZone } from "../user-time-zone";

type Tx = Prisma.TransactionClient;

/**
 * The month a legacy `period` stands for. It was written as midnight on the
 * 1st in the server's own zone, so as an instant it can fall on the last day
 * of the month before (east of UTC); 15 days later is mid-month in any zone
 * and the process zone never matters.
 */
export function monthOfPeriod(period: Date): MonthKey {
	const mid = new Date(period.getTime() + 15 * 86_400_000);
	return mid.getUTCFullYear() * 100 + mid.getUTCMonth() + 1;
}

/** The person's budget month and what it is read with. */
export async function legacyClock(
	tx: Tx,
	userId: string,
	now: Date,
	timeZone: string | null,
) {
	const user = await tx.user.findUniqueOrThrow({
		where: { id: userId },
		select: { homeCurrency: true, fiscalMonthStartDay: true },
	});
	const startDay = Math.min(28, Math.max(1, user.fiscalMonthStartDay));
	const zone = await userTimeZone(tx, userId, timeZone ?? undefined);
	const today = isoDateIn(now, zone);
	return {
		homeCurrency: user.homeCurrency,
		startDay,
		zone,
		today,
		current: budgetMonthOf(today, [{ fromMonth: 0, startDay }]),
	};
}

/** The old rows set for `month`, oldest first; none means no budget that month. */
export async function limitsOfMonth(tx: Tx, userId: string, month: MonthKey) {
	const rows = await tx.budget.findMany({
		where: { userId },
		orderBy: [{ createdAt: "asc" }, { id: "asc" }],
	});
	return rows.filter((r) => monthOfPeriod(r.period) === month);
}

/** Whether the next budget read would move old limits in. */
export async function limitsWait(
	tx: Tx,
	userId: string,
	now: Date,
	timeZone: string | null,
): Promise<boolean> {
	const { current } = await legacyClock(tx, userId, now, timeZone);
	return (await limitsOfMonth(tx, userId, current)).length > 0;
}
