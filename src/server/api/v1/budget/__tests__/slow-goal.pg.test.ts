/**
 * A savings goal that is reached only after the last month a month key has
 * (2999): the month, the year and the history still answer, with the goal as
 * set and no month it is reached in.
 */
import { contract } from "@retrospend/api-contract";
import { describe, expect, it, vi } from "vitest";
import { fixtureDb } from "~/test/pg-harness";
import { call, expectBody } from "../../core/__tests__/harness";
import { bookedUser, mobileFrom, usd, uuid } from "./fixtures";

const asMobile = mobileFrom("198.51.100.86");

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));

const c = contract.budget;
type Target = { amount: unknown; perMonth: unknown; projectedMonth: unknown };
type Month = {
	groups: {
		id: string | null;
		role: string | null;
		envelopes: { id: string; target: Target | null }[];
	}[];
};

async function setup() {
	const s = await bookedUser();
	const as = await asMobile(s.user.id);
	const month = async () =>
		expectBody<Month>(await call("/budget/month", { headers: as }), c.month);
	const groupId = (await month()).groups.find((g) => g.role === "SPENDING")?.id;
	const create = async (target: object, kind = "SAVINGS") => {
		const id = uuid();
		const response = await call("/budget/envelopes", {
			method: "POST",
			headers: as,
			body: { id, name: "Boat", groupId, kind, target, categoryIds: [] },
			idempotent: true,
		});
		return { id, response };
	};
	return { as, month, create };
}

describe("a savings goal that takes longer than months go", () => {
	it.each([
		// 2,000,000 cents at 100 a month: 20,000 months, some 1,666 years.
		[
			"20,000.00 at 1.00 a month",
			{ amount: "20000", monthly: "1" },
			{ amount: usd(2_000_000), perMonth: usd(100) },
		],
		// At 1,000 ARS a dollar, 20,000,000.00 ARS is 20,000.00 USD and 10.00 ARS a cent.
		[
			"the least a month that is a cent, in another currency",
			{ amount: "20000000", monthly: "10", currency: "ARS" },
			{ amount: usd(2_000_000), perMonth: usd(1) },
		],
		// 0.01 ARS is nothing in USD, so it never gets there.
		[
			"the smallest amount of another currency",
			{ amount: "20000000", monthly: "0.01", currency: "ARS" },
			{ amount: usd(2_000_000), perMonth: usd(0) },
		],
	])("%s", async (_name, goal, shown) => {
		const { as, month, create } = await setup();
		await fixtureDb.exchangeRate.createMany({
			data: ["official", "blue"].map((type) => ({
				currency: "ARS",
				type,
				rate: 1000,
				date: new Date(new Date().toISOString().slice(0, 10)),
			})),
			skipDuplicates: true,
		});
		const { id, response } = await create({ kind: "SAVINGS", ...goal });
		expect(response.status).toBe(201);
		const target = (await month()).groups
			.flatMap((g) => g.envelopes)
			.find((e) => e.id === id)?.target;
		expect(target).toMatchObject({ ...shown, projectedMonth: null });
		for (const [path, route] of [
			["/budget/year", c.year],
			["/budget/history", c.history],
		] as const)
			await expectBody(await call(path, { headers: as }), route);
	});

	it("99,999,999,999 a month until 2999, whose total no amount can say", async () => {
		const { month, create } = await setup();
		const { id, response } = await create({
			kind: "SAVINGS",
			monthly: "99999999999",
			dueDate: "2999-12-31",
		});
		expect(response.status).toBe(201);
		const shown = (await month()).groups
			.flatMap((g) => g.envelopes)
			.find((e) => e.id === id);
		expect(shown?.target).toMatchObject({ totalAtDue: null });
	});
});
