/**
 * The budget is not sent back by the phone: its closed months are computed
 * again on the server. While protection is on, the server drops the marks that
 * say which months changed (20261224100000_protection_guard), so a turn-off
 * has to say it for all of them.
 */
import { randomUUID } from "node:crypto";
import { contract } from "@retrospend/api-contract";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
	addKeys,
	cleanUpKeys,
} from "~/server/services/protection/switch-test-support";
import { DEC_2, NOV_10, person, rate } from "~/test/device-server/due-person";
import { endsWithProtectionOff } from "~/test/protected-accounts";
import {
	adminDb,
	call,
	createTestUser,
	expectBody,
	fixtureDb,
} from "../../core/__tests__/harness";
import { newPhone, protect, stage, turnOff } from "./switch-phone";

endsWithProtectionOff();

vi.setConfig({ testTimeout: 60_000 });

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

beforeAll(async () => {
	vi.useFakeTimers({ toFake: ["Date"], now: NOV_10 });
	await rate("1400");
});
afterAll(async () => {
	vi.useRealTimers();
	await adminDb.exchangeRate.deleteMany({ where: { currency: "ARS" } });
	await cleanUpKeys();
});

describe("a shared cost another member changed while the account was protected", () => {
	it("counts as it is now in the closed month at the first read after turning off", async () => {
		const { userId } = await person();
		await addKeys(userId);
		// No entry of their own in November: every row that goes back marks its
		// own month, and one there would have November computed again by itself.
		await adminDb.expense.deleteMany({ where: { userId } });
		const { user: bob } = await createTestUser();
		// Bob paid USD 4 in November, half of it this person's, who filed it
		// under no category: a filed one is marked again as its link goes back.
		const cost = await fixtureDb.sharedTransaction.create({
			data: {
				description: "Dinner",
				amount: 4,
				currency: "USD",
				date: new Date(NOV_10),
				paidByType: "user",
				paidById: bob.id,
				createdByType: "user",
				createdById: bob.id,
				splitParticipants: {
					create: [userId, bob.id].map((participantId) => ({
						id: randomUUID(),
						participantType: "user" as const,
						participantId,
						shareAmount: 2,
						verificationStatus: "ACCEPTED" as const,
					})),
				},
			},
			include: { splitParticipants: true },
		});

		vi.setSystemTime(DEC_2);
		const phone = await newPhone(userId);
		const overspent = async () => {
			const month = await expectBody<{ summary: { overspent: number } }>(
				await call("/budget/month-summary?month=202611", {
					headers: phone.headers,
				}),
				contract.budget.monthSummary,
			);
			return month.summary.overspent;
		};
		// The first read of the month closes November.
		await call("/budget/month", { headers: phone.headers });
		// Nothing is assigned for it, and USD 2 at the blue rate of 1,400 is
		// ARS 2,800.
		expect(await overspent()).toBe(280_000);

		const rows = await protect(phone);
		// Bob makes it USD 10, half still this person's.
		await fixtureDb.sharedTransaction.update({
			where: { id: cost.id },
			data: { amount: 10 },
		});
		for (const { id } of cost.splitParticipants)
			await fixtureDb.splitParticipant.update({
				where: { id },
				data: { shareAmount: 5 },
			});
		const book = { createdById: userId };
		expect(await adminDb.budgetDirty.count({ where: { book } })).toBe(0);

		await stage(phone, rows);
		expect((await turnOff(phone, rows)).status).toBe(200);
		// Asked first of all: a later read would notice the old month by itself,
		// and this one would have shown it as it was.
		// USD 5 at 1,400.
		expect(await overspent()).toBe(700_000);
	});
});
