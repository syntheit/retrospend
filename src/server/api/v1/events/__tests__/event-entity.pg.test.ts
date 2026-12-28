/**
 * The id an event names comes from the answer, or from the route's own path
 * when the answer has none. An id in the body is what the caller says: it is
 * checked nowhere, and an event is kept when protection turns on.
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
	adminDb,
	asMobile,
	call,
	createTestUser,
} from "../../core/__tests__/harness";

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));

async function caller() {
	const { user } = await createTestUser();
	const headers = await asMobile(user.id);
	const send = async (path: string, body: object) =>
		(await call(path, { method: "POST", headers, body, idempotent: true }))
			.status;
	const events = () =>
		adminDb.apiEvent.findMany({
			where: { userId: user.id },
			select: { type: true, entityType: true, entityId: true },
		});
	return { userId: user.id, send, events };
}

describe("the id of an event", () => {
	it("is not one the body brought to a route that takes none", async () => {
		const { send, events } = await caller();
		await send("/notifications/read-all", {
			id: randomUUID(),
			rows: [{ row: { id: randomUUID() } }],
		});
		expect(await events()).toEqual([
			expect.objectContaining({ entityType: null, entityId: null }),
		]);
	});

	it("is the one of the path where the answer has none, whatever the body says", async () => {
		const { userId, send, events } = await caller();
		const { id } = await adminDb.notification.create({
			data: { userId, type: "EXPENSE_SPLIT", title: "Dinner", body: "" },
		});
		await send(`/notifications/${id}/read`, { id: randomUUID() });
		expect(await events()).toEqual([
			expect.objectContaining({ entityType: "notification", entityId: id }),
		]);
	});
});
