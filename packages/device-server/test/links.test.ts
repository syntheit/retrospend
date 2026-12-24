/**
 * The person's category on a shared expense: never in a request, and never
 * lost, whatever becomes of the server's answer.
 */
import type { RetrospendClient } from "@retrospend/api-client";
import { createRetrospendClient } from "@retrospend/api-client";
import { beforeEach, describe, expect, it } from "vitest";
import { type PersonalStore, protectedClient } from "../src";
import { MAY_ARRIVE_MS, type SetLinks } from "../src/links";
import { memoryNotes } from "./notes";

const EXPENSE = {
	amount: "10",
	currency: "ARS",
	description: "Dinner",
	date: "2026-10-14",
	paidBy: { type: "user" as const, id: "me" },
	splitWith: [{ type: "user" as const, id: "me" }],
	splitMode: "EQUAL" as const,
};
type Row = { description: string; amount: string; currency: string };

/** What outlives the app: the server's rows, the phone's notes and links. */
let server: Map<string, Row>;
let kept: Map<string, unknown>;
let linked: Map<string, string | null>;
/** What the server is sent, and what becomes of its answer. */
let bodies: Record<string, unknown>[];
let answer: "comes" | "is lost" | "never asked" | "refuses";
/** What the phone knows of the server: its rows at the last sync. */
let synced: Map<string, Row>;
let offline: boolean;
/** The sync brings the shared rows and cannot say it has everything. */
let partly: boolean;
let clock: number;

beforeEach(() => {
	server = new Map();
	kept = new Map();
	linked = new Map();
	synced = new Map();
	bodies = [];
	answer = "comes";
	offline = false;
	partly = false;
	clock = Date.parse("2026-10-15T12:00:00Z");
});

/** The app started: a new store over what outlived the last one. */
function start(): RetrospendClient {
	const store: PersonalStore = {
		notes: memoryNotes(kept),
		sync: async () => {
			if (!offline) synced = new Map(server);
			return {
				pulled: 0,
				sent: 0,
				issues: 0,
				status: offline ? "offline" : partly ? "syncing" : "ok",
			};
		},
		read: async ({ input }) => {
			const ids = (input as { expenseIds?: string[] }).expenseIds ?? [];
			const own = ids.flatMap((id) => {
				const categoryId = linked.get(id);
				return categoryId ? [[id, { id: categoryId, name: categoryId }]] : [];
			});
			return {
				ok: true,
				value: {
					categories: Object.fromEntries(own),
					excludeFromAnalytics: false,
				},
			};
		},
		write: async ({ input }) => {
			const link = input as SetLinks;
			if (!("expense" in link)) throw new Error("Not in this test");
			const { id, categoryId, ifSaved } = link.expense;
			const row = synced.get(id);
			if (!row || (ifSaved && ifSaved.amount !== row.amount))
				return { ok: false, error: { code: "not_found", status: 404 } };
			linked.set(id, categoryId);
			return { ok: true, value: {} };
		},
		onChange: () => () => undefined,
	};
	const remote = createRetrospendClient({
		baseUrl: "https://example.test",
		fetch: async (input, init) => {
			const request = new Request(input as Request, init);
			if (request.method === "GET")
				return Response.json({ id: "e", category: null });
			const body = (await request.json()) as Row & { id: string };
			bodies.push(body);
			if (answer === "refuses")
				return Response.json(
					{ code: "bad_request", status: 400 },
					{ status: 400 },
				);
			if (answer === "never asked") throw new TypeError("no network");
			const id = body.id ?? new URL(request.url).pathname.split("/").at(-1);
			if (!request.url.endsWith("/undo")) server.set(id, body);
			if (answer === "is lost") throw new TypeError("no network");
			return Response.json({ id, undo: `undo-${bodies.length}`, redo: "redo" });
		},
	});
	let made = 0;
	return protectedClient(remote, store, {
		key: () => `0000000${++made}-0000-4000-8000-000000000000`,
		seed: async () => "seed",
		now: () => new Date(clock),
	});
}
const create = (api: RetrospendClient, id = "e", key = "tap") =>
	api["shared-expenses"].create(
		{ ...EXPENSE, id, categoryId: "food" },
		{ context: { idempotencyKey: key } },
	);
const links = () => [...kept.keys()].filter((k) => k.startsWith("link:"));
/** Any personal call: the router catches up beside it. */
async function use(api: RetrospendClient) {
	await api.expenses.list({ limit: 1 });
	await new Promise((done) => setTimeout(done, 5));
}

describe("a category on a shared expense", () => {
	it("stays here, and is linked once the row is", async () => {
		await create(start());
		expect(bodies).toEqual([{ ...EXPENSE, id: "e" }]);
		expect(linked.get("e")).toBe("food");
		expect(links()).toEqual([]);
	});

	it("names the row itself when the caller did not, so it can be found again", async () => {
		answer = "is lost";
		await expect(
			start()["shared-expenses"].create({ ...EXPENSE, categoryId: "food" }),
		).rejects.toThrow();
		await use(start());
		expect([...linked.values()]).toEqual(["food"]);
	});

	it("is finished at the next start when the app died after the server took a direct call", async () => {
		answer = "is lost";
		await expect(create(start())).rejects.toThrow();
		expect(linked.size).toBe(0);
		await use(start());
		expect(linked.get("e")).toBe("food");
		expect(links()).toEqual([]);
	});

	it("is finished by the outbox's retry of the same key", async () => {
		answer = "is lost";
		await expect(create(start())).rejects.toThrow();
		answer = "comes";
		await create(start());
		expect(linked.get("e")).toBe("food");
		expect(links()).toEqual([]);
	});

	it("is dropped when the server never took the write, or refused it", async () => {
		answer = "never asked";
		await expect(create(start())).rejects.toThrow();
		await use(start());
		expect(links()).toHaveLength(1);
		clock += MAY_ARRIVE_MS;
		await use(start());
		expect(links()).toEqual([]);
		answer = "refuses";
		await expect(create(start(), "f", "tap-2")).rejects.toThrow();
		expect(links()).toEqual([]);
		expect(linked.size).toBe(0);
	});

	it("waits while the phone cannot sync, and the write is answered", async () => {
		const api = start();
		offline = true;
		expect(await create(api)).toMatchObject({ id: "e" });
		expect(linked.size).toBe(0);
		offline = false;
		await use(api);
		expect(linked.get("e")).toBe("food");
	});

	it("is kept when the server takes the write only after the phone had looked", async () => {
		answer = "never asked";
		await expect(create(start())).rejects.toThrow();
		await use(start());
		server.set("e", EXPENSE);
		await use(start());
		expect(linked.get("e")).toBe("food");
	});

	it("is not changed back by an earlier edit whose answer was lost", async () => {
		await create(start());
		const edit = { ...EXPENSE, id: "e", amount: "20" };
		const api = start();
		answer = "never asked";
		await expect(
			api["shared-expenses"].update({ ...edit, categoryId: "fun" }),
		).rejects.toThrow();
		answer = "comes";
		await api["shared-expenses"].update({ ...edit, categoryId: "work" });
		await use(start());
		expect(linked.get("e")).toBe("work");
		expect(links()).toEqual([]);
	});

	it("is linked by a sync that brought the row and not yet everything, which never drops one", async () => {
		partly = true;
		await create(start());
		expect(linked.get("e")).toBe("food");
		answer = "never asked";
		await expect(create(start(), "f", "tap-2")).rejects.toThrow();
		clock += MAY_ARRIVE_MS;
		await use(start());
		expect(links()).toHaveLength(1);
		partly = false;
		await use(start());
		expect(links()).toEqual([]);
	});

	it("changes with an edit only if the server has the edit", async () => {
		await create(start());
		const edit = { ...EXPENSE, id: "e", amount: "20", categoryId: "fun" };
		answer = "never asked";
		await expect(start()["shared-expenses"].update(edit)).rejects.toThrow();
		await use(start());
		expect(linked.get("e")).toBe("food");
		answer = "is lost";
		await expect(start()["shared-expenses"].update(edit)).rejects.toThrow();
		await use(start());
		expect(linked.get("e")).toBe("fun");
	});

	it("comes back with the undo of an edit, and goes again with the redo", async () => {
		const api = start();
		await create(api);
		const edited = await api["shared-expenses"].update({
			...EXPENSE,
			id: "e",
			categoryId: "fun",
		});
		expect(linked.get("e")).toBe("fun");
		// After a restart too.
		const undone = await start()["shared-expenses"].undo({
			token: edited.undo as string,
		});
		expect(linked.get("e")).toBe("food");
		await start()["shared-expenses"].undo({ token: undone.redo as string });
		expect(linked.get("e")).toBe("fun");
	});

	it("is laid over what the server answers", async () => {
		const api = start();
		await create(api);
		expect(await api["shared-expenses"].get({ id: "e" })).toMatchObject({
			category: { id: "food" },
		});
	});
});
