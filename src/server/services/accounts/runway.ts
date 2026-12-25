/**
 * Runway: average monthly spending over up to the last six months, in the
 * target currency (moved out of routers/wealth.ts unchanged). Same spending
 * as every other total: finalized, not excluded, amortized purchases counted
 * once through their monthly parts.
 *
 * Everything is counted in whole days of the user's zone, as the rows' own
 * days are read, never in parts of one: a phone that turns protection on asks
 * a moment after the server did and has to get the same. While the rate and the
 * rows stay the same, so does the figure, from midnight to midnight.
 */
import { fromMinorUnits } from "@retrospend/domain/money";
import { sumInDec } from "@retrospend/domain/money-dec";
import { roundedMinor } from "@retrospend/domain/money-minor";
import { dec } from "@retrospend/domain/precise-decimal";
import { addMonthsClamped } from "@retrospend/domain/recurring";
import {
	calendarDaysBetween,
	startOfNextDayIn,
} from "@retrospend/domain/time-zone";
import { findExchangeRate } from "~/server/exchange-rates";
import { spentItems } from "~/server/services/figures/spent";
import { getExcludedProjectIds } from "~/server/services/shared-expense-integration";
import { reportSpendingWhere } from "~/server/services/spending";
import type { PrismaClient } from "~prisma";

const DAYS_PER_MONTH = 30.436875;

export async function runwayStats(
	db: PrismaClient,
	userId: string,
	targetCurrency: string,
	timeZone: string,
) {
	const now = new Date();
	// From the day after the one six months ago: with that one too, a bill of
	// this day of the month would count seven times and be divided by six.
	const sixMonths = {
		gte: startOfNextDayIn(addMonthsClamped(now, -6, timeZone), timeZone),
		lte: new Date(startOfNextDayIn(now, timeZone).getTime() - 1),
	};
	const [oldestExpenseOverall, excludedProjectIds] = await Promise.all([
		db.expense.findFirst({
			where: reportSpendingWhere(userId),
			orderBy: { date: "asc" },
			select: { date: true },
		}),
		getExcludedProjectIds(db, userId),
	]);

	let monthsActive = 1;
	if (oldestExpenseOverall) {
		const days = calendarDaysBetween(oldestExpenseOverall.date, now, timeZone);
		monthsActive = Math.min(6, Math.max(1, days / DAYS_PER_MONTH));
	}

	const [items, targetRate] = await Promise.all([
		spentItems(db, {
			userId,
			date: sixMonths,
			excludedProjectIds,
		}),
		findExchangeRate(db, targetCurrency, now),
	]);

	// monthsActive is a count of months, not money; the exact average rounds
	// once to the currency's minor units, which is what the wire carries.
	const average = sumInDec(items, targetCurrency, targetRate?.rate).div(
		dec(monthsActive),
	);
	return {
		averageMonthlySpend: fromMinorUnits(
			roundedMinor(average, targetCurrency),
			targetCurrency,
		),
		monthsActive: Math.round(monthsActive),
	};
}
