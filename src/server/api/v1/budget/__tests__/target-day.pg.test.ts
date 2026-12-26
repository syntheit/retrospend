/**
 * A target's day that is no day, or in a year the budget does not have, is
 * refused, never stored as another one.
 */
import { contract } from "@retrospend/api-contract";
import { describe, expect, it, vi } from "vitest";
import { fixtureDb } from "~/test/pg-harness";
import { call, expectBody, expectProblem } from "../../core/__tests__/harness";
import { bookedUser, mobileFrom, uuid } from "./fixtures";

const asMobile = mobileFrom("198.51.100.87");

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));

const c = contract.budget;
type Month = {
	groups: { id: string | null; role: string | null }[];
};

async function setup() {
	const s = await bookedUser();
	const as = await asMobile(s.user.id);
	const month = async () =>
		expectBody<Month>(await call("/budget/month", { headers: as }), c.month);
	const groupId = (await month()).groups.find((g) => g.role === "SPENDING")?.id;
	const create = async (target: object, kind: string) => {
		const id = uuid();
		const response = await call("/budget/envelopes", {
			method: "POST",
			headers: as,
			body: { id, name: "Boat", groupId, kind, target, categoryIds: [] },
			idempotent: true,
		});
		return { id, response };
	};
	return { month, create };
}

describe("a target's day", () => {
	it.each(["2026-02-31", "0026-12-01", "3000-01-01"])(
		"%s is refused and stores nothing",
		async (dueDate) => {
			const { month, create } = await setup();
			const { id, response } = await create(
				{ kind: "BILL", amount: "10", dueDate, repeat: "MONTHLY" },
				"BILL",
			);
			await expectProblem(response, 400, "validation_failed");
			expect(await fixtureDb.envelope.findUnique({ where: { id } })).toBeNull();
			expect((await month()).groups.length).toBeGreaterThan(0);
		},
	);
});
