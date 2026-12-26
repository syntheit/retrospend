/**
 * A web mutation sent under a key, through the real route: it runs at most
 * once, only the fact that it ran is kept, and a key where it would be ignored
 * is refused. The rows are categories, which any signed-in person can add.
 */
import { randomUUID } from "node:crypto";
import { SERVER_KEY_PREFIX } from "@retrospend/api-contract/common";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	asMobile,
	call as callV1,
} from "~/server/api/v1/core/__tests__/harness";
import * as store from "~/server/services/api-v1/idempotency.service";
import { adminDb, createTestUser, fixtureDb } from "~/test/pg-harness";
import { webOf } from "./web-route";

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));
afterEach(() => vi.restoreAllMocks());

const CREATE = "categories.create";
const rent = { name: "Rent", color: "blue" };
const food = { name: "Food", color: "blue" };

async function someone() {
	const { user, db } = await createTestUser();
	const web = await webOf(user.id);
	return {
		...web,
		id: user.id,
		db,
		names: async () =>
			(await fixtureDb.category.findMany({ where: { userId: user.id } }))
				.map((c) => c.name)
				.sort(),
	};
}
const keyRows = (key: string) =>
	adminDb.idempotencyKey.findMany({ where: { key } });
const REUSED = { status: 422, problem: "idempotency_key_reused" };
const RAN = { status: 409, problem: "idempotency_replay_unavailable" };

describe("a mutation under a key", () => {
	it("refuses another body, and the same body says that it ran", async () => {
		const me = await someone();
		const key = randomUUID();
		expect(await me.call(CREATE, rent, key)).toMatchObject({
			status: 200,
			data: { name: "Rent" },
		});
		expect(await me.call(CREATE, food, key)).toEqual(REUSED);
		expect(await me.call(CREATE, rent, key)).toEqual(RAN);
		expect(await me.names()).toEqual(["Rent"]);
	});

	it("keeps only the fact that it ran, nothing of the answer", async () => {
		const me = await someone();
		const key = randomUUID();
		await me.call(CREATE, rent, key);
		expect(await keyRows(key)).toMatchObject([
			{ userId: me.id, status: 200, responseBody: null },
		]);
	});

	it("frees the key of a refused write, so a corrected one runs", async () => {
		const me = await someone();
		const key = randomUUID();
		// Refused by the input's own check, and by the service: the name is taken.
		expect((await me.call(CREATE, { name: "" }, key)).status).toBe(400);
		await me.call(CREATE, rent);
		const taken = await me.call(CREATE, rent, key);
		expect(taken.status).toBe(409);
		expect(taken.problem ?? "").not.toMatch(/^idempotency/);
		expect(await keyRows(key)).toEqual([]);
		expect((await me.call(CREATE, food, key)).status).toBe(200);
		expect(await me.names()).toEqual(["Food", "Rent"]);
	});

	it("runs one of two that arrive at once", async () => {
		const me = await someone();
		const key = randomUUID();
		const ends = await Promise.all([
			me.call(CREATE, rent, key),
			me.call(CREATE, food, key),
		]);
		expect(ends.map((e) => e.status).sort()).toEqual([200, 422]);
		expect(await me.names()).toHaveLength(1);
	});

	it("says that the same one is still being written", async () => {
		const me = await someone();
		const key = randomUUID();
		await store.startIdempotentRequest(me.db, {
			userId: me.id,
			key,
			requestHash: await store.hashRequest("TRPC", CREATE, rent),
		});
		expect(await me.call(CREATE, rent, key)).toEqual({
			status: 409,
			problem: "idempotency_in_progress",
		});
		expect(await me.names()).toEqual([]);
	});

	it("knows nothing of a key a day old, or of another person's", async () => {
		const [me, other] = [await someone(), await someone()];
		const key = randomUUID();
		await me.call(CREATE, rent, key);
		expect((await other.call(CREATE, food, key)).status).toBe(200);
		await adminDb.idempotencyKey.updateMany({
			where: { userId: me.id, key },
			data: { expiresAt: new Date(Date.now() - 1000) },
		});
		expect((await me.call(CREATE, food, key)).status).toBe(200);
		expect(await me.names()).toEqual(["Food", "Rent"]);
		expect(await other.names()).toEqual(["Food"]);
	});

	it("answers as ever when only the note of it fails, and never runs again", async () => {
		const me = await someone();
		const key = randomUUID();
		const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
		await adminDb.$executeRawUnsafe(
			`ALTER TABLE "idempotency_key" ADD CONSTRAINT "no_note" CHECK ("key" <> '${key}' OR "completedAt" IS NULL)`,
		);
		try {
			expect(await me.call(CREATE, rent, key)).toMatchObject({
				status: 200,
				data: { name: "Rent" },
			});
		} finally {
			await adminDb.$executeRawUnsafe(
				`ALTER TABLE "idempotency_key" DROP CONSTRAINT "no_note"`,
			);
		}
		expect(log).toHaveBeenCalledOnce();
		expect(String(log.mock.calls[0]?.[0])).not.toContain("Rent");
		expect((await me.call(CREATE, rent, key)).problem).toBe(
			"idempotency_in_progress",
		);
		expect(await me.names()).toEqual(["Rent"]);
	});

	it("runs as ever without a key, as often as it is sent", async () => {
		const me = await someone();
		for (const one of [rent, food])
			expect((await me.call(CREATE, one)).status).toBe(200);
		expect(
			await adminDb.idempotencyKey.count({ where: { userId: me.id } }),
		).toBe(0);
	});
});

describe("a key that would be ignored is refused", () => {
	const BAD = { status: 400, problem: "bad_request" };

	it.each(Object.values(SERVER_KEY_PREFIX))(
		"the server's own %s",
		async (prefix) => {
			const me = await someone();
			expect(await me.call(CREATE, rent, `${prefix}abc`)).toEqual(BAD);
			expect(await me.names()).toEqual([]);
		},
	);

	it.each(["envelope.setLimitPreview", "corrections.correct.preview"])(
		"on the dry run %s, which would burn it",
		async (path) => {
			const me = await someone();
			const key = randomUUID();
			expect(await me.call(path, {}, key)).toEqual(BAD);
			expect(await keyRows(key)).toEqual([]);
		},
	);

	it.each(["sharedTransaction.create", "guest.resume"])(
		"on %s, which also answers people without an account",
		async (path) => {
			const me = await someone();
			expect(await me.call(path, {}, randomUUID())).toEqual(BAD);
		},
	);

	it("on a read", async () => {
		const me = await someone();
		expect(await me.read("categories.getAll", randomUUID())).toBe(400);
		expect(await me.read("categories.getAll")).toBe(200);
	});

	it("on a batch, which has one key for several writes", async () => {
		const me = await someone();
		const { status, body } = await me.batch(CREATE, [rent, food], randomUUID());
		expect(status).toBe(400);
		expect(JSON.stringify(body)).toContain("bad_request");
		expect(await me.names()).toEqual([]);
		// Without one a batch is what the web sends all day.
		expect((await me.batch(CREATE, [rent, food])).status).toBe(200);
		expect(await me.names()).toEqual(["Food", "Rent"]);
	});
});

describe("the web and API v1 share the key", () => {
	it("in either order", async () => {
		const me = await someone();
		const headers = await asMobile(me.id);
		const [first, second] = [randomUUID(), randomUUID()];
		const v1 = (body: unknown, key: string) =>
			callV1("/categories", {
				method: "POST",
				headers,
				body,
				idempotent: key,
			});
		expect((await me.call(CREATE, rent, first)).status).toBe(200);
		const met = await v1(rent, first);
		expect([met.status, (await met.json()).code]).toEqual([
			422,
			"idempotency_key_reused",
		]);
		expect((await v1(food, second)).status).toBe(201);
		expect(await me.call(CREATE, food, second)).toEqual(REUSED);
		expect(await me.names()).toEqual(["Food", "Rent"]);
	});

	it("a v1 route that hands its headers to a tRPC procedure takes its key once", async () => {
		const me = await someone();
		const headers = await asMobile(me.id);
		const key = randomUUID();
		// It runs auth.recordConsent with the request's own headers, key and all.
		const send = () =>
			callV1("/me/consent", {
				method: "POST",
				headers,
				body: { consentVersion: "2026-10" },
				idempotent: key,
			});
		const sent = await send();
		expect(sent.status, await sent.clone().text()).toBe(200);
		expect((await send()).headers.get("idempotent-replayed")).toBe("true");
		expect(await keyRows(key)).toHaveLength(1);
		const { consentVersion } = await adminDb.user.findUniqueOrThrow({
			where: { id: me.id },
		});
		expect(consentVersion).toBe("2026-10");
	});
});

describe("what became of a write", () => {
	it("tells it apart, and never writes", async () => {
		const [me, other] = [await someone(), await someone()];
		const key = randomUUID();
		const asked = { key, path: CREATE, input: rent };
		expect(await me.ask(asked)).toBe("unknown");
		expect(await keyRows(key)).toEqual([]);
		expect(await me.names()).toEqual([]);

		const id = await store.startIdempotentRequest(me.db, {
			userId: me.id,
			key,
			requestHash: await store.hashRequest("TRPC", CREATE, rent),
		});
		expect(await me.ask(asked)).toBe("running");
		if (id.kind !== "started") throw new Error("not started");
		await store.releaseIdempotentRequest(me.db, id.id);

		await me.call(CREATE, rent, key);
		expect(await me.ask(asked)).toBe("unkept");
		expect(await me.ask({ ...asked, input: food })).toBe("reused");
		expect(await me.ask({ ...asked, path: "categories.update" })).toBe(
			"reused",
		);
		expect(await other.ask(asked)).toBe("unknown");
		expect(await me.names()).toEqual(["Rent"]);
	});

	it("reads nothing of the server's own keys", async () => {
		const me = await someone();
		const asked = { key: "undo:abc", path: CREATE, input: rent };
		expect(await me.call("writes.ask", asked)).toMatchObject({ status: 400 });
	});
});
