/**
 * A non-USD book for the month close characterization tests (PR0 of
 * docs/roadmap/slice-device-month-close.md): Rent, Dining, Groceries and the
 * default Spending envelope, a home currency with its own rates, a zone and a
 * start day. The clock is frozen by the caller (`vi.setSystemTime`); every
 * read here passes its own `now` as well, so no step depends on the real day.
 * Amounts are decimal text in the home currency unless a row names another.
 */
import { randomUUID } from "node:crypto";
import { vi } from "vitest";
import type { SetupInput } from "~/lib/schemas/envelope";
import { userTransaction } from "~/server/db-tx";
import { forUser } from "~/server/services/preview";
import { adminDb, fixtureDb } from "~/test/pg-harness";
import { Prisma } from "~prisma";
import { ensureMonthsClosed } from "../month-close.service";
import { setupEnvelopeBook } from "../setup.mutation";
import { seedUser } from "./pg-fixture";

/** Dated before every row the tests write, so no row is valued at a nearest rate. */
export const RATE_DAY = new Date("2026-09-01T00:00:00.000Z");

export interface RateSet {
	currency: string;
	/** Rate type to units per USD, decimal text. */
	rates: Readonly<Record<string, string>>;
}

export async function installRates(set: RateSet) {
	for (const [type, rate] of Object.entries(set.rates))
		await adminDb.exchangeRate.upsert({
			where: {
				date_currency_type: { date: RATE_DAY, currency: set.currency, type },
			},
			create: { date: RATE_DAY, currency: set.currency, type, rate },
			update: { rate },
		});
}

export async function removeRates(set: RateSet) {
	await adminDb.exchangeRate.deleteMany({
		where: {
			date: RATE_DAY,
			currency: set.currency,
			type: { in: Object.keys(set.rates) },
		},
	});
}

export const ARS_RATES: RateSet = {
	currency: "ARS",
	rates: { blue: "1545", official: "1000" },
};
export const JPY_RATES: RateSet = {
	currency: "JPY",
	rates: { official: "150" },
};

export interface WorldOptions {
	currency: string;
	/** Units per USD of the book's default rate type: how a row's USD value is stored. */
	perUsd: string;
	rateType: string;
	zone: string;
	startDay: number;
	/** The frozen instant the book is set up at (it decides the start month). */
	setupAt: Date;
	/** Minor units of the home currency. */
	startingMinor: number;
	style?: "FLEX" | "LIMITS";
	/** Set-aside targets in minor units of the home currency, by envelope name (Limits). */
	targets?: Readonly<Record<string, number>>;
}

export interface World {
	userId: string;
	bookId: string;
	opts: WorldOptions;
	/** Envelope ids by name. */
	env: Record<string, string>;
	/** Category ids by envelope name (Spending has none). */
	cat: Record<string, string>;
}

export async function world(opts: WorldOptions): Promise<World> {
	vi.setSystemTime(opts.setupAt);
	const s = await seedUser();
	const groceries = await fixtureDb.category
		.create({ data: { name: "Groceries", color: "blue", userId: s.user.id } })
		.then((c) => c.id);
	await adminDb.user.update({
		where: { id: s.user.id },
		data: {
			homeCurrency: opts.currency,
			fiscalMonthStartDay: opts.startDay,
			timeZone: opts.zone,
		},
	});
	const target = (name: string) => {
		const amountMinor = opts.targets?.[name];
		return amountMinor === undefined
			? {}
			: {
					target: {
						kind: "MONTHLY" as const,
						amountMinor,
						mode: "SET_ASIDE" as const,
						cadence: "MONTH" as const,
					},
				};
	};
	const envelope = (
		key: string,
		name: string,
		groupKey: string,
		categoryIds: string[],
		isDefault = false,
	) => ({
		key,
		name,
		groupKey,
		kind: "MONTHLY" as const,
		isDefault,
		categoryIds,
		...target(name),
	});
	const setup: SetupInput = {
		style: opts.style ?? "FLEX",
		currency: opts.currency,
		startingMoneyMinor: opts.startingMinor,
		groups: [
			{ key: "bills", name: "Bills", role: "BILLS" },
			{ key: "spending", name: "Spending", role: "SPENDING" },
		],
		envelopes: [
			envelope("rent", "Rent", "bills", [s.rent]),
			envelope("dining", "Dining", "spending", [s.dining]),
			envelope("groceries", "Groceries", "spending", [groceries]),
			envelope("spending", "Everything else", "spending", [], true),
		],
	};
	await forUser(s.user.id).apply(setupEnvelopeBook, {
		...setup,
		timeZone: opts.zone,
	});
	const book = await adminDb.budgetBook.findFirstOrThrow({
		where: { createdById: s.user.id },
		include: { envelopes: true },
	});
	await adminDb.bookPeriod.updateMany({
		where: { bookId: book.id },
		data: { rateType: opts.rateType },
	});
	return {
		userId: s.user.id,
		bookId: book.id,
		opts,
		env: Object.fromEntries(book.envelopes.map((e) => [e.name, e.id])),
		cat: { Rent: s.rent, Dining: s.dining, Groceries: groceries },
	};
}

/** One expense, booked as the app books it: its own currency and a USD value. */
export function spend(
	w: World,
	p: {
		amount: string;
		currency: string;
		/** Instant of the row; the calendar date is the one in UTC. */
		date: string;
		categoryName?: string;
	},
) {
	const a = new Prisma.Decimal(p.amount);
	const home = p.currency === w.opts.currency;
	return fixtureDb.expense.create({
		data: {
			userId: w.userId,
			title: "Row",
			amount: a,
			currency: p.currency,
			date: new Date(p.date),
			categoryId: p.categoryName ? (w.cat[p.categoryName] ?? null) : null,
			amountInUSD: home ? a.div(w.opts.perUsd).toDecimalPlaces(8) : a,
			exchangeRate: home ? new Prisma.Decimal(w.opts.perUsd) : 1,
			pricingSource: "MANUAL",
			direction: "OUT",
			entryKind: "STANDARD",
		},
	});
}

/** Assigns `amount` (decimal, home currency) from To assign to an envelope in a month. */
export function assign(
	w: World,
	month: number,
	name: string,
	amount: string,
	kind: "ASSIGN" | "PLAN_FUND" = "ASSIGN",
) {
	return adminDb.budgetMovement.create({
		data: {
			id: randomUUID(),
			bookId: w.bookId,
			month,
			toEnvelopeId: w.env[name],
			amount,
			kind,
			actorUserId: w.userId,
		},
	});
}

/**
 * The close entry point, as every read calls it, in its own user-scoped
 * transaction. The frozen clock moves to `now` first, so the close is stamped
 * (closedAt) at the instant the read says, and rows written after it by
 * `spend` are created after it.
 */
export function closeAt(w: World, now: Date) {
	vi.setSystemTime(now);
	return userTransaction(adminDb, w.userId, (tx) =>
		ensureMonthsClosed(tx, w.userId, now),
	);
}

export const closesOf = (w: World) =>
	adminDb.monthClose.findMany({
		where: { bookId: w.bookId },
		orderBy: { month: "asc" },
	});

export const planFundRows = (w: World, month?: number) =>
	adminDb.budgetMovement.findMany({
		where: {
			bookId: w.bookId,
			kind: "PLAN_FUND",
			...(month === undefined ? {} : { month }),
		},
		orderBy: [{ createdAt: "asc" }, { id: "asc" }],
	});

/** A dirty mark's judged day: its createdAt, set by hand, since the trigger stamps the real clock. */
export function stampMarks(w: World, createdAt: Date) {
	return adminDb.budgetDirty.updateMany({
		where: { bookId: w.bookId },
		data: { createdAt },
	});
}

export const ZONE_BA = "America/Argentina/Buenos_Aires";
export const OCT_1 = new Date("2026-10-01T15:00:00Z");

export const arsWorld = (
	extra: Partial<WorldOptions> = {},
	setupAt: Date = OCT_1,
) =>
	world({
		currency: "ARS",
		perUsd: "1545",
		rateType: "blue",
		zone: ZONE_BA,
		startDay: 1,
		setupAt,
		startingMinor: 100_000_000,
		...extra,
	});

/**
 * An ARS book set up Oct 1 (blue) with Dining assigned 300,000.00
 * (30,000,000) in October and 100,000.00 (10,000,000) spent on Oct 12:
 * Dining's Left at October's end is 20,000,000, carried.
 */
export async function arsDiningBook() {
	const w = await arsWorld();
	await assign(w, 202610, "Dining", "300000");
	const row = await spend(w, {
		amount: "100000",
		currency: "ARS",
		date: "2026-10-12T15:00:00Z",
		categoryName: "Dining",
	});
	return { w, row };
}
