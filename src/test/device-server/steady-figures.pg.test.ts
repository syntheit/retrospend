/**
 * Turning protection on compares the server's figures with the phone's, asked
 * a moment later, so no figure may move with the time of day.
 */
import { randomUUID } from "node:crypto";
import { callOn } from "@retrospend/api-client";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createCaller } from "~/server/api/root";
import { createTRPCContext } from "~/server/api/trpc";
import { asMobile, webCookieFor } from "~/server/api/v1/core/__tests__/harness";
import { ipFor } from "~/server/api/v1/vault/__tests__/vault-route-support";
import { seedUser } from "~/server/services/envelope/__tests__/pg-fixture";
import {
	CLOCK,
	cleanUpKeys,
	fullAccount,
} from "~/server/services/protection/switch-test-support";
import {
	personalReads,
	type Read,
} from "../../../packages/device-account/src/reads";
import type { ParityLedger } from "../parity/ledger";
import {
	dropParityRates,
	type RateSeed,
	seedParityRates,
} from "../parity/rates";
import { adminDb, fixtureDb } from "../pg-harness";
import { remote } from "./phone-kit";

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined, getAll: () => [] }),
}));
vi.mock("~/env", async (importOriginal) => {
	const actual = await importOriginal<typeof import("~/env")>();
	return {
		...actual,
		env: new Proxy(actual.env, {
			get: (target, key) =>
				key === "ADVANCED_PROTECTION_ENABLED" ? true : Reflect.get(target, key),
		}),
	};
});

const SECOND = 1000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ZONE = "America/Argentina/Buenos_Aires";

let rates: RateSeed;
beforeAll(async () => {
	vi.useFakeTimers({ toFake: ["Date"], now: CLOCK });
	rates = await seedParityRates(30);
}, 120_000);
afterAll(async () => {
	vi.useRealTimers();
	await dropParityRates(rates);
	await cleanUpKeys();
});

type Api = ReturnType<typeof remote>;

async function rowsOf(api: Api) {
	const rows: unknown[] = [];
	let cursor: string | undefined;
	do {
		const page = await api.protection.exportRows({ cursor, limit: 1000 });
		rows.push(...page.rows);
		cursor = page.nextCursor ?? undefined;
	} while (cursor);
	return rows;
}

async function answersAt(api: Api, reads: readonly Read[], at: number) {
	vi.setSystemTime(at);
	await adminDb.$executeRaw`DELETE FROM "api_rate_limit"`;
	const answers = new Map<string, string>();
	for (const { route, input, leaveOut = [] } of reads) {
		const answer = await callOn(api)(route.split("."), input, {
			context: {},
		}).then(
			(value) => ({ value }),
			(error: { code?: string }) => ({ refused: error.code }),
		);
		const { value } = answer as { value?: Record<string, unknown> };
		for (const field of leaveOut) delete value?.[field];
		answers.set(
			`${route} ${JSON.stringify(input) ?? ""}`,
			JSON.stringify(answer),
		);
	}
	return answers;
}

/** The person's calls, from a phone in Buenos Aires. */
async function apiOf(userId: string, ip: number): Promise<Api> {
	const headers = {
		...(await asMobile(userId)),
		...ipFor(ip),
		"x-timezone": ZONE,
	};
	return remote(() => headers);
}

/** What it is asked at CLOCK, once the first looks have written what they write. */
async function readsOf(api: Api): Promise<Read[]> {
	const now = CLOCK.getTime();
	const warm = personalReads([], now, ZONE);
	await answersAt(api, warm, now);
	await answersAt(api, warm, now);
	return personalReads((await rowsOf(api)) as never, now, ZONE);
}

/** The reads that answer otherwise `later` than at CLOCK. */
async function movedAfter(
	api: Api,
	reads: readonly Read[],
	later: number,
): Promise<string[]> {
	const first = await answersAt(api, reads, CLOCK.getTime());
	const then = await answersAt(api, reads, CLOCK.getTime() + later);
	return [...then].flatMap(([asked, answer]) =>
		answer === first.get(asked) ? [] : [asked],
	);
}

/**
 * Two seconds and half an hour after CLOCK's time of day, on each day a window
 * may begin or end on: rows whose moment passes between two readings.
 */
const MOMENTS = [
	...new Set([
		...Array.from({ length: 13 }, (_, n) =>
			new Date(CLOCK).setUTCMonth(CLOCK.getUTCMonth() - n),
		),
		...Array.from({ length: 370 }, (_, n) => CLOCK.getTime() - n * DAY),
	]),
].flatMap((at) => [at + 2 * SECOND, at + HOUR / 2]);

/** A row of every kind that has a time of day, at each of those moments. */
async function seedMoments({
	userId,
	bobId,
	bookId,
	categoryIds,
	templateIds,
}: ParityLedger): Promise<void> {
	// No two amounts are the same, so one that comes and one that goes show.
	await fixtureDb.expense.createMany({
		data: MOMENTS.map((at, i) => ({
			id: randomUUID(),
			userId,
			title: `moment ${i}`,
			amount: 1000 + 7 * i,
			currency: "ARS",
			date: new Date(at),
			categoryId: categoryIds[i % categoryIds.length],
			recurringTemplateId: i % 2 === 0 ? null : templateIds[0],
			pricingSource: "MANUAL" as const,
			status: "FINALIZED" as const,
			exchangeRate: 1000,
			amountInUSD: (1000 + 7 * i) / 1000,
		})),
	});
	const shared = MOMENTS.map((at, i) => ({
		id: randomUUID(),
		description: `shared moment ${i}`,
		amount: 5000 + 11 * i,
		currency: "ARS",
		date: new Date(at),
		paidByType: "user" as const,
		paidById: bobId,
		createdByType: "user" as const,
		createdById: bobId,
	}));
	await fixtureDb.sharedTransaction.createMany({ data: shared });
	await adminDb.splitParticipant.createMany({
		data: shared.map((s) => ({
			transactionId: s.id,
			participantType: "user" as const,
			participantId: userId,
			shareAmount: s.amount,
			verificationStatus: "ACCEPTED" as const,
		})),
	});
	// Closes nobody has read, a week old in the next minutes.
	const closes = await adminDb.monthClose.findMany({
		where: { bookId },
		orderBy: { month: "desc" },
		take: 2,
	});
	expect(closes).toHaveLength(2);
	for (const [i, later] of [2 * SECOND, HOUR / 2].entries())
		await adminDb.monthClose.update({
			where: { id: closes[i]?.id },
			data: {
				acknowledgedAt: null,
				closedAt: new Date(CLOCK.getTime() - 7 * DAY + later),
			},
		});
}

it("every read a turn-on compares answers the same seconds later and an hour later", async () => {
	const { ledger } = await fullAccount();
	await seedMoments(ledger);
	const api = await apiOf(ledger.userId, 200);
	const reads = await readsOf(api);
	expect(reads.length).toBeGreaterThan(100);
	expect(await movedAfter(api, reads, 5 * SECOND)).toEqual([]);
	expect(await movedAfter(api, reads, HOUR)).toEqual([]);
}, 600_000);

it("the runway of a young account is worked out from whole days, on both routes and the web", async () => {
	const { user } = await seedUser();
	const userId = user.id;
	await adminDb.user.update({
		where: { id: userId },
		data: {
			homeCurrency: "ARS",
			timeZone: ZONE,
			defaultRateTypes: { ARS: "blue" },
		},
	});
	const spent = {
		userId,
		status: "FINALIZED" as const,
		pricingSource: "MANUAL" as const,
	};
	await fixtureDb.expense.createMany({
		data: [
			// Aug 30 in Buenos Aires, 45 days before Oct 14.
			{
				...spent,
				title: "Rent",
				amount: 59_920,
				currency: "ARS",
				date: new Date("2026-08-30T03:00:00Z"),
				exchangeRate: 1504,
				amountInUSD: 39.84,
			},
			// At the blue rate of Sep 23, the last one there is: 20 * 1,504 = 30,080.
			{
				...spent,
				title: "Books",
				amount: 20,
				currency: "USD",
				date: new Date("2026-10-01T03:00:00Z"),
				exchangeRate: 1,
				amountInUSD: 20,
			},
		],
	});
	await fixtureDb.assetAccount.create({
		data: {
			userId,
			name: "Savings",
			type: "CASH",
			currency: "ARS",
			balance: "182621.25",
			exchangeRate: 1504,
			exchangeRateType: "blue",
			isLiquid: true,
		},
	});
	const api = await apiOf(userId, 201);
	const reads = await readsOf(api);
	expect(await movedAfter(api, reads, 5 * SECOND)).toEqual([]);
	expect(await movedAfter(api, reads, HOUR)).toEqual([]);

	// 90,000 in 45 days, and a month has 30.436875: 60,873.75 a month, of which
	// 182,621.25 is three.
	const monthly = { minor: 6_087_375, currency: "ARS" };
	expect(await api.accounts.runway({})).toEqual({
		averageMonthlySpend: monthly,
		monthsActive: 1,
	});
	expect((await api.accounts.summary()).runway).toEqual({ months: 3, monthly });
	const web = createCaller(
		await createTRPCContext({
			headers: new Headers({
				...(await webCookieFor(userId)),
				"x-timezone": ZONE,
			}),
		}),
	);
	expect(
		(await web.wealth.getRunwayStats({ currency: "ARS" })).averageMonthlySpend,
	).toBe(60_873.75);
}, 120_000);
