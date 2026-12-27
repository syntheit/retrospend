/**
 * Moving a split expense out of its project, or to another one, on Postgres
 * (F8 of the review of 2026-12-27): the database refuses a move the person
 * could not take back, and the answer says so instead of being a server error.
 * Sofia (owner) added and paid the dinner; Martin edits both trips and only
 * adds to the third.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { adminDb } from "~/test/pg-harness";
import {
	arsUser,
	seedProject,
	seedRates,
	type TestUser,
} from "../../__tests__/g3-fixtures";
import { asMobile, call, expectProblem } from "../../core/__tests__/harness";

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));

describe("moving a split expense", () => {
	let sofia: TestUser;
	let martin: TestUser;
	let as: { sofia: Record<string, string>; martin: Record<string, string> };
	let trip: string;
	let other: string;
	let adds: string;
	let dinner: string;

	const body = (projectId?: string, paidBy = sofia) => ({
		amount: "900",
		currency: "ARS",
		description: "Dinner",
		date: "2026-10-10",
		paidBy: { type: "user", id: paidBy.user.id },
		splitMode: "EQUAL",
		...(projectId && { projectId }),
	});
	const put = (
		headers: Record<string, string>,
		projectId?: string,
		paidBy?: TestUser,
	) =>
		call(`/shared-expenses/${dinner}`, {
			method: "PUT",
			headers,
			body: body(projectId, paidBy),
			idempotent: true,
		});
	const projectOf = async () =>
		(
			await adminDb.sharedTransaction.findUniqueOrThrow({
				where: { id: dinner },
			})
		).projectId;

	beforeAll(async () => {
		await seedRates();
		[sofia, martin] = [await arsUser(), await arsUser()];
		as = {
			sofia: await asMobile(sofia.user.id),
			martin: await asMobile(martin.user.id),
		};
		[trip, other, adds] = [
			await seedProject(sofia, [{ user: martin, role: "EDITOR" }]),
			await seedProject(sofia, [{ user: martin, role: "EDITOR" }]),
			await seedProject(sofia, [{ user: martin, role: "CONTRIBUTOR" }]),
		];
	});
	beforeEach(async () => {
		const made = await call("/shared-expenses", {
			method: "POST",
			headers: as.sofia,
			body: {
				...body(trip),
				splitWith: [sofia, martin].map((u) => ({
					type: "user",
					id: u.user.id,
				})),
			},
			idempotent: true,
		});
		dinner = (await made.json()).id;
	});

	it("out of its project is for whoever added it, also when an editor paid", async () => {
		await expectProblem(await put(as.martin), 403, "forbidden");
		// Who pays afterwards does not make it his either.
		await expectProblem(
			await put(as.martin, undefined, martin),
			403,
			"forbidden",
		);
		expect(await projectOf()).toBe(trip);
		expect((await put(as.sofia)).status).toBe(200);
		expect(await projectOf()).toBeNull();
	});

	it("to another project is for whoever may edit it there", async () => {
		await expectProblem(await put(as.martin, adds), 403, "forbidden");
		expect(await projectOf()).toBe(trip);
		expect((await put(as.martin, other)).status).toBe(200);
		expect(await projectOf()).toBe(other);
	});

	it("an edit that keeps the project still works for an editor", async () => {
		expect((await put(as.martin, trip)).status).toBe(200);
	});
});
