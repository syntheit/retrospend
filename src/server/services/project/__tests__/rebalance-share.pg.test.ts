/**
 * Adding someone to past expenses writes every split row again. What is each
 * person's own stays: the category of their share, where it came from, and the
 * id their phone's sealed link names. ARS home, Blue ARS 1,545: a USD 30
 * dinner Ana paid, split with Bob, then Carl joins it.
 */
import { dayKey } from "@retrospend/domain/time-zone";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
	arsUser,
	ref,
	seedProject,
	type TestUser,
} from "~/server/api/v1/__tests__/g3-fixtures";
import { asMobile, call } from "~/server/api/v1/core/__tests__/harness";
import { adminDb, fixtureDb } from "~/test/pg-harness";

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));

let ana: TestUser;
let bob: TestUser;
let carl: TestUser;

beforeAll(async () => {
	const date = new Date(`${dayKey(new Date())}T00:00:00.000Z`);
	await adminDb.exchangeRate.upsert({
		where: { date_currency_type: { date, currency: "ARS", type: "blue" } },
		create: { date, currency: "ARS", type: "blue", rate: "1545" },
		update: { rate: "1545" },
	});
	[ana, bob, carl] = [await arsUser(), await arsUser(), await arsUser()];
});

const category = async (u: TestUser, name: string) =>
	(
		await fixtureDb.category.create({
			data: { userId: u.user.id, name, color: "sky" },
		})
	).id;

const rowsOf = async (transactionId: string) =>
	new Map(
		(await adminDb.splitParticipant.findMany({ where: { transactionId } })).map(
			(r) => [
				r.participantId,
				{
					id: r.id,
					share: r.shareAmount.toString(),
					categoryId: r.categoryId,
					categorySource: r.categorySource,
				},
			],
		),
	);

describe("a rebalance over other people's shares", () => {
	it("previews and saves new amounts and keeps each share's id, category and source", async () => {
		const project = await seedProject(ana, [
			{ user: bob, role: "EDITOR" },
			{ user: carl, role: "CONTRIBUTOR" },
		]);
		const food = await category(ana, "Food");
		const fun = await category(bob, "Fun");
		const share = (u: TestUser, categoryId: string) => ({
			...ref(u),
			shareAmount: "15",
			verificationStatus: "ACCEPTED" as const,
			categoryId,
		});
		const dinner = await adminDb.sharedTransaction.create({
			data: {
				description: "Dinner",
				amount: "30",
				currency: "USD",
				date: new Date(),
				paidByType: "user",
				paidById: ana.user.id,
				createdByType: "user",
				createdById: ana.user.id,
				projectId: project,
				splitMode: "EQUAL",
				splitParticipants: {
					create: [
						{ ...share(ana, food), categorySource: "USER" },
						{ ...share(bob, fun), categorySource: "NAME_MATCH" },
					],
				},
			},
		});
		const before = await rowsOf(dinner.id);
		const headers = await asMobile(bob.user.id);
		const send = async (suffix: string) => {
			const res = await call(`/projects/${project}/rebalance${suffix}`, {
				method: "POST",
				headers,
				idempotent: true,
				body: { person: { type: "user", id: carl.user.id } },
			});
			const text = await res.text();
			expect(res.status, text).toBe(200);
			return text;
		};

		const preview = await send("/preview");
		expect(await rowsOf(dinner.id)).toEqual(before);
		// What Bob owes Ana: USD 15 is ARS 23,175.00, USD 10 is ARS 15,450.00.
		expect(preview).toContain("2317500");
		expect(preview).toContain("1545000");

		await send("");
		const after = await rowsOf(dinner.id);
		expect(after.get(ana.user.id)).toEqual({
			...before.get(ana.user.id),
			share: "10",
		});
		expect(after.get(bob.user.id)).toEqual({
			...before.get(bob.user.id),
			share: "10",
		});
		expect(after.get(carl.user.id)).toMatchObject({
			share: "10",
			categoryId: null,
			categorySource: null,
		});
	});
});
