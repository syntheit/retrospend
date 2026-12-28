/**
 * An edit of a shared expense beside somebody who takes themselves off it in
 * the same moment. The edit has read three shares and finds two: it stores
 * nothing and says `busy`, the web and API v1 alike, and sent again it goes
 * through for the people who are left.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { webOf } from "~/server/api/__tests__/web-route";
import { closeGates, openGates, overlap } from "~/test/attack/overlap";
import { adminDb } from "~/test/pg-harness";
import {
	arsUser,
	seedProject,
	seedRates,
	type TestUser,
} from "../../__tests__/g3-fixtures";
import { asMobile, call } from "../../core/__tests__/harness";

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined, getAll: () => [] }),
}));

describe("an edit beside somebody who leaves the expense", () => {
	let mia: TestUser;
	let beto: TestUser;
	let caro: TestUser;
	let trip: string;
	let mine: Record<string, string>;

	beforeAll(async () => {
		await openGates();
		await seedRates();
		[mia, beto, caro] = [await arsUser(), await arsUser(), await arsUser()];
		mine = await asMobile(mia.user.id);
		trip = await seedProject(mia, [
			{ user: beto, role: "EDITOR" },
			{ user: caro, role: "EDITOR" },
		]);
	});
	afterAll(closeGates);

	const body = (description: string) => ({
		amount: "900",
		currency: "ARS",
		description,
		date: "2026-10-10",
		paidBy: { type: "user", id: mia.user.id },
		splitMode: "EQUAL",
		projectId: trip,
	});
	const people = () =>
		[mia, beto, caro].map((u) => ({ type: "user", id: u.user.id }));
	async function dinner() {
		const made = await call("/shared-expenses", {
			method: "POST",
			headers: mine,
			body: { ...body("Dinner"), splitWith: people() },
			idempotent: true,
		});
		return (await made.json()).id as string;
	}
	const titleOf = async (id: string) =>
		(await adminDb.sharedTransaction.findUniqueOrThrow({ where: { id } }))
			.description;
	const sharesOf = (id: string) =>
		adminDb.splitParticipant.findMany({
			where: { transactionId: id },
			select: { participantId: true, hasUnseenChanges: true },
		});
	const leave = async (id: string) =>
		(await webOf(caro.user.id)).call("verification.removeSelf", { txnId: id });

	/** The edit has read its shares and waits when Caro's removal commits. */
	async function besideCaro<T>(id: string, edit: () => Promise<T>) {
		const logged = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const r = await overlap(caro.user.id, () => leave(id), edit);
			expect(r.first.status).toBe(200);
			expect(r.waited).toBe(true);
			expect(logged.mock.calls.flat().join("\n")).toContain(
				"a write reached 1 of 2 shares",
			);
			return r.second;
		} finally {
			logged.mockRestore();
		}
	}
	async function goesThrough(id: string, status: number) {
		expect(status).toBe(200);
		expect(await titleOf(id)).toBe("Supper");
		const shares = await sharesOf(id);
		expect(shares).toHaveLength(2);
		expect(
			shares.find((s) => s.participantId === beto.user.id)?.hasUnseenChanges,
		).toBe(true);
	}

	it("is busy on API v1, and goes through when it is sent again", async () => {
		const id = await dinner();
		const rename = () =>
			call(`/shared-expenses/${id}`, {
				method: "PUT",
				headers: mine,
				body: body("Supper"),
				idempotent: true,
			});
		const lost = await besideCaro(id, rename);
		expect(lost.status).toBe(503);
		expect(await lost.json()).toMatchObject({ code: "busy" });
		expect(lost.headers.get("retry-after")).not.toBeNull();
		expect(await titleOf(id)).toBe("Dinner");
		await goesThrough(id, (await rename()).status);
	});

	it("is busy on the web, and goes through when it is sent again", async () => {
		const id = await dinner();
		const web = await webOf(mia.user.id);
		const rename = () =>
			web.call("sharedTransaction.update", { id, description: "Supper" });
		const lost = await besideCaro(id, rename);
		expect(lost).toMatchObject({ status: 503, problem: "busy" });
		expect(await titleOf(id)).toBe("Dinner");
		await goesThrough(id, (await rename()).status);
	});
});
