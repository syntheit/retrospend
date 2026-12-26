import { startOfDayIn, startOfNextDayIn } from "@retrospend/domain/time-zone";
import type { Keyring } from "~/server/crypto/field-crypto";
import type { Prisma, PrismaClient } from "~prisma";
import { pgLower, searchesInAppLoaded } from "./search-fold";
import { listedEntryWhere } from "./spending";

/** The value as an ILIKE pattern that matches only itself. */
const escapeLike = (text: string) => text.replace(/[\\%_]/g, "\\$&");

/**
 * Which of several equal expenses is named, on both paths: a server with
 * sealed text and a phone take the other one than a plain server, and turning
 * protection on compares their answers.
 */
const NEWEST_FIRST = [
	{ date: "desc" },
	{ id: "desc" },
] satisfies Prisma.ExpenseOrderByWithRelationInput[];

/**
 * An expense with the same title (any case), amount, currency and day, for
 * the duplicate warning: 50 EUR is not a duplicate of 50 USD. `amount` as
 * decimal text is compared exactly; the day is the one `date` falls on in the
 * user's `timeZone`. Without a `currency`, any currency matches.
 *
 * Titles may be ciphertext, so with a
 * `keyring` (the same switch as search and title suggestions, `searchesInApp`)
 * Postgres filters by user, amount, currency and day only, and the titles of
 * those few rows (opened by the client, field-open.ts) are compared here. The candidates are one day of
 * one amount in one currency, so no row window is needed. Without a keyring
 * Postgres compares the title too, as before. Both compare titles literally and
 * case-insensitively, per code point: no trimming, no accent folding, and `%`,
 * `_` and backslash are ordinary characters. Prisma's insensitive `equals` is
 * `ILIKE`, so the SQL path escapes those three first (`escapeLike`); the app
 * path compares `pgLower` text, the fold ILIKE applies.
 */
export async function findDuplicateExpense(
	db: PrismaClient,
	userId: string,
	input: {
		title: string;
		amount: number | string;
		currency?: string;
		date: Date;
		timeZone: string;
	},
	options: { keyring?: Keyring } = {},
) {
	const { keyring } = options;
	const where = {
		// Money in never makes an expense look like a duplicate.
		...listedEntryWhere(userId),
		amount: { equals: input.amount },
		...(input.currency ? { currency: input.currency } : {}),
		date: {
			gte: startOfDayIn(input.date, input.timeZone),
			lt: startOfNextDayIn(input.date, input.timeZone),
		},
	};

	if (!(await searchesInAppLoaded(keyring)))
		return await db.expense.findFirst({
			where: {
				...where,
				title: { equals: escapeLike(input.title), mode: "insensitive" },
			},
			orderBy: NEWEST_FIRST,
			select: { id: true, title: true },
		});

	const wanted = pgLower(input.title);
	const rows = await db.expense.findMany({
		where,
		orderBy: NEWEST_FIRST,
		select: { id: true, title: true },
	});
	return rows.find((row) => pgLower(row.title) === wanted) ?? null;
}
