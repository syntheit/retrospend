/**
 * once(): the one owner of claim, run, complete and release for a keyed write
 * (API v1 and the web's money sheets), against the real key table.
 */
import { randomUUID } from "node:crypto";
import { SERVER_KEY_PREFIX } from "@retrospend/api-contract/common";
import { describe, expect, it, vi } from "vitest";
import { adminDb, createTestUser } from "~/test/pg-harness";
import { hashRequest, once } from "../idempotency.service";

async function request(key: string = randomUUID(), body: unknown = { a: 1 }) {
	const { user, db } = await createTestUser();
	const requestHash = await hashRequest("TRPC", "x.y", body);
	return { db, request: { userId: user.id, key, requestHash } };
}
const written = (body?: unknown) => async () => ({
	result: "written",
	status: 200,
	body,
});
const rows = (key: string) =>
	adminDb.idempotencyKey.findMany({ where: { key } });

describe("once", () => {
	it.each([
		...Object.values(SERVER_KEY_PREFIX).map((prefix) => `${prefix}abc`),
		"with a space",
		"",
		"x".repeat(256),
	])("runs nothing under the key %j, and stores no row", async (key) => {
		const { db, request: one } = await request(key);
		const run = vi.fn(written());
		await expect(once(db, one, {}, run)).resolves.toEqual({
			kind: "invalid_key",
		});
		await expect(once(db, one, { replayOnly: true }, run)).resolves.toEqual({
			kind: "invalid_key",
		});
		expect(run).not.toHaveBeenCalled();
		expect(await rows(key)).toEqual([]);
	});

	it("keeps only the fact that it ran when there is no body to keep", async () => {
		const { db, request: one } = await request();
		await expect(once(db, one, {}, written())).resolves.toEqual({
			kind: "ran",
			result: "written",
		});
		expect(await rows(one.key)).toMatchObject([
			{ status: 200, responseBody: null, completedAt: expect.any(Date) },
		]);
		const again = vi.fn(written());
		await expect(once(db, one, {}, again)).resolves.toEqual({
			kind: "replay_unavailable",
		});
		expect(again).not.toHaveBeenCalled();
	});

	it("frees the key of a write that failed, and passes the failure on", async () => {
		const { db, request: one } = await request();
		const failure = new Error("refused");
		await expect(once(db, one, {}, () => Promise.reject(failure))).rejects.toBe(
			failure,
		);
		expect(await rows(one.key)).toEqual([]);
	});

	it("claims nothing when it only asks", async () => {
		const { db, request: one } = await request();
		const run = vi.fn(written());
		await expect(once(db, one, { replayOnly: true }, run)).resolves.toEqual({
			kind: "unknown",
		});
		expect(run).not.toHaveBeenCalled();
		expect(await rows(one.key)).toEqual([]);
	});
});
