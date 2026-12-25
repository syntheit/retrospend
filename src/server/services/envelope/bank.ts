/**
 * "Does this match your bank?" (D16 c, SPEC §5.11): what the budget holds
 * (To assign + Σ Left + assigned to next month, the invariant's left side)
 * against the Wealth accounts that are part of the budget (MONEY-MOVES §2.1:
 * by default cash and bank accounts and cards in the book currency; a card
 * balance counts against you). Money people owe you is in neither and is
 * shown apart. Accounts in another currency are valued at today's rate; one
 * without a rate is listed with no value and the check is incomplete (R14).
 * Welcome back's "Set what I have now" uses the same numbers as its prefill.
 */

import { inBudget, worthOf } from "@retrospend/domain/accounts/places";
import { budgetHoldsOf } from "@retrospend/domain/envelope/budget-holds";
import { addDays } from "@retrospend/domain/envelope/calendar";
import { EnvelopeError } from "@retrospend/domain/envelope/errors";
import type { Minor, MissingRate } from "@retrospend/domain/envelope/types";
import { toMinor } from "@retrospend/domain/envelope/units";
import { convertToBook } from "@retrospend/domain/envelope/valuation";
import type { BankSide } from "~/lib/schemas/envelope-book";
import type { Prisma } from "~prisma";
import { sortByText } from "../text-order";
import type { MonthRead } from "./month-read";
import { currentRateType, loadRateBook } from "./rate-book";

type Tx = Prisma.TransactionClient;

/**
 * An Adjustment that makes the budget hold an amount would absorb rows left
 * out for a missing rate (R14): refused until the rates are set, naming the
 * currencies.
 */
export function requireComplete(view: MonthRead) {
	const currencies = [
		...new Set(view.loaded.missingRates.map((r) => r.currency)),
	].sort();
	if (currencies.length > 0)
		throw new EnvelopeError(
			"INVALID",
			`a rate is missing for ${currencies.join(", ")}: set it first, so the budget counts every row`,
		);
}

/** What the budget holds, for an Adjustment to measure against: refused while a rate is missing. */
export function holdsForAdjustment(view: MonthRead): Minor {
	requireComplete(view);
	return budgetHolds(view);
}

/** To assign + Σ Left + Assigned(next month): everything the budget holds today. */
export function budgetHolds(view: MonthRead): Minor {
	return budgetHoldsOf(view.loaded.input);
}

export async function bankSide(
	tx: Tx,
	userId: string,
	view: MonthRead,
): Promise<BankSide> {
	const { loaded } = view;
	const H = loaded.book.currency;
	const money = (minor: Minor) => ({ minor, currency: H });
	// By name, sorted here: a name may be ciphertext in the database (text-order.ts).
	const accounts = sortByText(
		await tx.assetAccount.findMany({ where: { userId, closedAt: null } }),
		(a) => a.name,
	).filter((a) => inBudget(a, H));
	const foreign = [...new Set(accounts.map((a) => a.currency))].filter(
		(c) => c !== H,
	);
	const rates = foreign.length
		? await loadRateBook(tx, {
				bookCurrency: H,
				rateTypes: [currentRateType(loaded), "official"],
				since: addDays(loaded.today, -31),
				extraCurrencies: foreign,
			})
		: null;
	const ctx = rates
		? { ...loaded.valuation, usdRate: rates.lookup }
		: loaded.valuation;
	const missing: MissingRate[] = [];
	const lines = accounts.map((a) => {
		const worth = worthOf(a.type, a.balance);
		const v = convertToBook(
			worth.toString(),
			a.currency,
			{
				date: loaded.today,
				month: loaded.input.currentMonth,
				foreignRateType: a.exchangeRateType ?? "official",
			},
			ctx,
		);
		if (!v.ok) missing.push(v.missing);
		return {
			id: a.id,
			name: a.name,
			worth: {
				minor: toMinor(worth.toString(), a.currency),
				currency: a.currency,
			},
			value: v.ok ? money(v.minor) : null,
		};
	});
	const bank = lines.reduce((t, l) => t + (l.value?.minor ?? 0), 0);
	const holds = budgetHolds(view);
	const missingRates = [...view.dto.missingRates, ...missing];
	return {
		holds: money(holds),
		accounts: lines,
		bank: money(bank),
		difference: money(bank - holds),
		held: view.dto.owed.held,
		reconciledAt: loaded.row.reconciledAt,
		incomplete: missingRates.length > 0 || view.dto.incomplete,
		missingRates: missingRates.map(({ currency, rateType, date }) => ({
			currency,
			rateType,
			date,
		})),
	};
}
