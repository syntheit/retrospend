import { BUDGET_PROBLEM_CODES } from "@retrospend/api-contract/errors";
import { describe, expect, it } from "vitest";
import { type BudgetRefusal, budgetRefusalOf } from "./budget-wire";
import { createRetrospendClient } from "./index";

const ID = "0b1f6d6e-3c1a-4f1e-9a57-5c1f4d3a2b10";
const MOVE = {
	id: ID,
	month: 202611,
	from: ID,
	to: ID,
	amount: "10.00",
	kind: "MOVE" as const,
};

/** A refused move through the real client, answered with this problem body. */
async function refused(status: number, body: Record<string, unknown>) {
	const client = createRetrospendClient({
		baseUrl: "https://example.test",
		fetch: (async () =>
			new Response(JSON.stringify({ status, ...body }), {
				status,
				headers: { "content-type": "application/problem+json" },
			})) as unknown as typeof fetch,
	});
	return client.budget.move(MOVE).then(
		() => null,
		(e: unknown) => budgetRefusalOf(e),
	);
}

describe("budgetRefusalOf", () => {
	it("reads the stable code and, on a cap, what the envelope holds", async () => {
		expect(
			await refused(400, {
				code: "budget_over_cap",
				availableMinor: 2_910_000,
				detail: "that is more than the envelope holds",
			}),
		).toEqual({ code: "budget_over_cap", availableMinor: 2_910_000 });
	});

	it("reads every budget code, each as itself", async () => {
		for (const code of BUDGET_PROBLEM_CODES) {
			const got = await refused(409, { code });
			expect(got?.code, code).toBe(code);
		}
	});

	it("is null for a refusal that is not a budget one, and for a server that answers bad_request", async () => {
		expect(await refused(400, { code: "bad_request" })).toBeNull();
		expect(await refused(409, { code: "conflict" })).toBeNull();
		expect(await refused(409, { code: "category_changed" })).toBeNull();
		expect(budgetRefusalOf(new Error("offline"))).toBeNull();
		expect(budgetRefusalOf(undefined)).toBeNull();
	});

	it("keeps availableMinor to a cap, and to an integer", async () => {
		expect(
			await refused(400, { code: "budget_month_closed", availableMinor: 5 }),
		).toEqual({ code: "budget_month_closed" });
		expect(
			await refused(400, { code: "budget_over_cap", availableMinor: 1.5 }),
		).toEqual({ code: "budget_over_cap" });
		expect(await refused(400, { code: "budget_over_cap" })).toEqual({
			code: "budget_over_cap",
		});
	});

	it("types a cap with its amount, so a sender can branch on the code", async () => {
		const r = (await refused(400, {
			code: "budget_over_cap",
			availableMinor: 7,
		})) as BudgetRefusal;
		const held = r.code === "budget_over_cap" ? r.availableMinor : undefined;
		expect(held).toBe(7);
	});
});
