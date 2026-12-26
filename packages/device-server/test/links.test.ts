/**
 * The person's category on a shared expense: never in a request, never lost,
 * and never changed by a write the server did not take, whatever becomes of its
 * answers.
 */
import type { RetrospendClient } from "@retrospend/api-client";
import { IDEMPOTENCY_TTL_MS } from "@retrospend/api-contract/common";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { WAIT_MS } from "../src/catch-up";
import { MAY_ARRIVE_MS } from "../src/link-notes";
import { sharedWorld } from "./fake-shared-server";

const EXPENSE = {
	amount: "10",
	currency: "ARS",
	description: "Dinner",
	date: "2026-10-14",
	paidBy: { type: "user" as const, id: "me" },
	splitWith: [{ type: "user" as const, id: "me" }],
	splitMode: "EQUAL" as const,
};
let world: ReturnType<typeof sharedWorld>;
beforeEach(() => {
	world = sharedWorld();
});

const create = (api: RetrospendClient, id = "e", key = "tap") =>
	api["shared-expenses"].create(
		{ ...EXPENSE, id, categoryId: "food" },
		{ context: { idempotencyKey: key } },
	);
const edit = (
	api: RetrospendClient,
	categoryId: string,
	key = "edit",
	over: object = {},
) =>
	api["shared-expenses"].update(
		{ ...EXPENSE, id: "e", ...over, categoryId },
		{ context: { idempotencyKey: key } },
	);
const undo = (api: RetrospendClient, token: unknown, key = "undo") =>
	api["shared-expenses"].undo(
		{ token: token as string },
		{ context: { idempotencyKey: key } },
	);
/** Any personal call, and what the router does beside it. */
async function use(api: RetrospendClient) {
	await api.expenses.list({ limit: 1 });
	await vi.waitFor(() => undefined);
	await new Promise((done) => setTimeout(done, 5));
}
const category = (id = "e") => world.linked.get(id);
/** A call whose answer does not come. */
const failing = (call: Promise<unknown>) => expect(call).rejects.toThrow();

describe("a category on a shared expense", () => {
	it("stays here, and is linked once the row is", async () => {
		const api = world.start();
		await create(api);
		await use(api);
		expect(world.bodies).toEqual([{ ...EXPENSE, id: "e" }]);
		expect(category()).toBe("food");
		expect(world.waiting()).toEqual([]);
	});

	it("names the row itself when the caller did not, so it can be found again, and says the same name on a retry", async () => {
		const tap = { context: { idempotencyKey: "tap" } };
		const unnamed = () =>
			world
				.start()
				["shared-expenses"].create({ ...EXPENSE, categoryId: "food" }, tap);
		world.fate = "answer lost";
		await failing(unnamed());
		world.fate = "answered";
		await unnamed();
		await use(world.start());
		expect(world.rows.size).toBe(1);
		expect([...world.linked.values()]).toEqual(["food"]);
	});

	it("is finished at the next start when the app died after the server took the write", async () => {
		world.fate = "answer lost";
		await failing(create(world.start()));
		expect(world.linked.size).toBe(0);
		await use(world.start());
		expect(category()).toBe("food");
		expect(world.waiting()).toEqual([]);
		// Asked, not sent again.
		expect(world.bodies).toHaveLength(1);
	});

	it("is finished also when the server kept no answer of the write", async () => {
		world.keepsNoAnswer = true;
		world.fate = "answer lost";
		await failing(create(world.start()));
		await use(world.start());
		expect(category()).toBe("food");
		expect(world.reported).toEqual([]);
	});

	it("is still finished when the first look after a start found no network", async () => {
		world.fate = "answer lost";
		await failing(create(world.start()));
		const api = world.start();
		world.offline = true;
		await use(api);
		expect(category()).toBeUndefined();
		world.offline = false;
		await use(api);
		expect(category()).toBe("food");
	});

	it("is not asked about, or given up, while its write is on the way", async () => {
		const api = world.start();
		await create(api, "other", "tap-0");
		await use(api);
		let arrive: () => void = () => undefined;
		world.road = new Promise((done) => {
			arrive = done;
		});
		const slow = create(api);
		await new Promise((done) => setTimeout(done, 5));
		// Another client of the same phone catches up meanwhile, for long.
		world.fate = "never arrives";
		await failing(edit(api, "fun", "edit-1", { id: "other" }));
		world.clock += MAY_ARRIVE_MS;
		world.asked = 0;
		await use(api);
		expect(world.asked).toBe(1);
		arrive();
		await slow;
		await use(api);
		expect(category()).toBe("food");
	});

	it("is finished by the outbox's retry of the same key", async () => {
		world.fate = "answer lost";
		await failing(create(world.start()));
		world.fate = "answered";
		const api = world.start();
		await create(api);
		await use(api);
		expect(category()).toBe("food");
		expect(world.waiting()).toEqual([]);
	});

	it("is dropped when the server never got the write, once it cannot come any more, or refused it", async () => {
		world.fate = "never arrives";
		await failing(create(world.start()));
		await use(world.start());
		expect(world.waiting()).toHaveLength(1);
		world.clock += MAY_ARRIVE_MS;
		await use(world.start());
		expect(world.waiting()).toEqual([]);
		world.fate = "refused";
		await failing(create(world.start(), "f", "tap-2"));
		expect(world.waiting()).toEqual([]);
		expect(world.linked.size).toBe(0);
		expect(world.reported).toEqual([]);
	});

	it("is listed for the person when nobody can say any more what became of the write", async () => {
		world.fate = "answer lost";
		await failing(create(world.start()));
		world.clock += IDEMPOTENCY_TTL_MS;
		await use(world.start());
		expect(world.linked.size).toBe(0);
		expect(world.reported).toMatchObject([
			{
				action: {
					route: ["phone", "setLinks"],
					input: { expense: { id: "e", categoryId: "food" } },
				},
				error: { code: "answer_expired" },
			},
		]);
		expect(world.waiting()).toEqual([]);
	});

	it("waits while the phone cannot sync, and the write is answered", async () => {
		const api = world.start();
		await create(api, "other", "tap-0");
		await use(api);
		let open: () => void = () => undefined;
		world.gate = new Promise((done) => {
			open = done;
		});
		expect(await create(api)).toMatchObject({ id: "e" });
		world.offline = true;
		open();
		await use(api);
		expect(category()).toBeUndefined();
		world.offline = false;
		await use(api);
		await use(api);
		expect(category()).toBe("food");
	});

	it("is kept when the server gets the write only after the phone had asked", async () => {
		world.fate = "never arrives";
		await failing(create(world.start()));
		await use(world.start());
		expect(world.linked.size).toBe(0);
		// The first request was only slow.
		world.fate = "answer lost";
		await failing(create(world.start()));
		await use(world.start());
		expect(category()).toBe("food");
	});

	describe("when the form asks what became of the write before it arrives", () => {
		const ask = (api: RetrospendClient) =>
			api["shared-expenses"].create(
				{ ...EXPENSE, id: "e", categoryId: "food" },
				{ context: { idempotencyKey: "tap", replayOnly: true } },
			);
		async function askedTooEarly() {
			const api = world.start();
			world.fate = "times out";
			await failing(create(api));
			world.fate = "answered";
			await failing(ask(api));
			expect(world.bodies).toEqual([]);
			expect(world.waiting()).toEqual(["link:tap"]);
			world.land();
			return api;
		}

		it("is laid once the form asks again", async () => {
			const api = await askedTooEarly();
			expect(await ask(api)).toMatchObject({ id: "e" });
			expect(world.bodies).toHaveLength(1);
			await use(api);
			expect(category()).toBe("food");
		});

		it("is laid also when only the phone asks again", async () => {
			const api = await askedTooEarly();
			await use(api);
			await use(api);
			expect(category()).toBe("food");
		});
	});

	it("is not changed back by an earlier edit whose answer was lost", async () => {
		await create(world.start());
		const api = world.start();
		world.fate = "never arrives";
		await failing(edit(api, "fun", "edit-1"));
		world.fate = "answered";
		await edit(api, "work", "edit-2");
		// The newer one stands, so the older is over: nobody asks about it again.
		world.asked = 0;
		await use(world.start());
		expect(category()).toBe("work");
		expect(world.waiting()).toEqual([]);
		expect(world.asked).toBe(0);
	});

	it("follows the last of two edits when neither answer came", async () => {
		await create(world.start());
		world.fate = "answer lost";
		await failing(edit(world.start(), "fun", "edit-1"));
		world.clock += 1;
		await failing(edit(world.start(), "work", "edit-2"));
		world.clock += 1;
		await use(world.start());
		expect(category()).toBe("work");
		// And a late retry of the first changes nothing.
		world.fate = "answered";
		await edit(world.start(), "fun", "edit-1");
		await use(world.start());
		expect(category()).toBe("work");
	});

	it("follows the last of two edits when the network fails between asking about one and the other", async () => {
		const api = world.start();
		await create(api);
		await use(api);
		// Both are still on their way when the phone gives up on them.
		world.fate = "times out";
		await failing(edit(api, "fun", "edit-1"));
		world.clock += 1;
		await failing(edit(api, "work", "edit-2"));
		world.land();
		world.answersLeft = 1;
		await use(world.start());
		expect(category()).toBe("fun");
		expect(world.waiting()).toEqual(["link:edit-2"]);
		world.answersLeft = Number.POSITIVE_INFINITY;
		await use(world.start());
		expect(category()).toBe("work");
		expect(world.waiting()).toEqual([]);
	});

	it("is linked by a sync that brought the row and not yet everything, which never drops one", async () => {
		world.partly = true;
		const api = world.start();
		await create(api);
		await use(api);
		expect(category()).toBe("food");
		await create(api, "gone", "tap-2");
		world.rows.delete("gone");
		await use(api);
		expect(world.waiting()).toHaveLength(1);
		world.partly = false;
		await use(world.start());
		// The row is not there and nothing is missing: somebody deleted it.
		expect(world.waiting()).toEqual([]);
		expect(world.reported).toEqual([]);
	});

	it("does not change with an edit that never reached the server, even one of the category alone", async () => {
		const api = world.start();
		await create(api);
		await use(api);
		world.fate = "never arrives";
		await failing(edit(api, "fun"));
		world.clock += MAY_ARRIVE_MS;
		await use(world.start());
		expect(category()).toBe("food");
		expect(world.waiting()).toEqual([]);
	});

	it("changes with a saved edit whose answer was lost, though somebody renamed the expense since", async () => {
		await create(world.start());
		world.fate = "answer lost";
		await failing(edit(world.start(), "fun", "edit", { amount: "20" }));
		world.rows.set("e", { ...EXPENSE, id: "e", description: "Renamed" });
		world.clock += MAY_ARRIVE_MS;
		await use(world.start());
		expect(category()).toBe("fun");
	});

	it("comes back with the undo of an edit, and goes again with the redo", async () => {
		const api = world.start();
		await create(api);
		const edited = await edit(api, "fun");
		await use(api);
		expect(category()).toBe("fun");
		// After a restart too.
		const later = world.start();
		const undone = await undo(later, edited.undo);
		await use(later);
		expect(category()).toBe("food");
		await undo(later, undone.redo, "redo");
		await use(later);
		expect(category()).toBe("fun");
	});

	it("comes back with the undo of an edit that was sent twice", async () => {
		await create(world.start());
		world.fate = "answer lost";
		await failing(edit(world.start(), "fun"));
		// Settled by asking, before the outbox tries again.
		await use(world.start());
		expect(category()).toBe("fun");
		world.fate = "answered";
		const api = world.start();
		const { undo: token } = await edit(api, "fun");
		await undo(api, token);
		await use(api);
		expect(category()).toBe("food");
	});

	it("comes back with the undo of an edit that was sent twice in a row", async () => {
		const first = world.start();
		await create(first);
		await use(first);
		world.fate = "answer lost";
		await failing(edit(first, "fun"));
		// Another phone's word for the same row arrives in between.
		world.linked.set("e", "fun");
		world.fate = "answered";
		const { undo: token } = await edit(first, "fun");
		await undo(first, token);
		await use(first);
		expect(category()).toBe("food");
	});

	it("is not forgotten when a retry is refused without a look at the write, or named another", async () => {
		await create(world.start());
		for (const [categoryId, again] of [
			["fun", () => edit(world.start(), "fun", "edit-fun")],
			["work", () => edit(world.start(), "x", "edit-work", { amount: "9" })],
		] as const) {
			world.fate = "answer lost";
			await failing(edit(world.start(), categoryId, `edit-${categoryId}`));
			world.fate = categoryId === "fun" ? "signed out" : "answered";
			await failing(again());
			world.fate = "answered";
			await use(world.start());
			expect(category()).toBe(categoryId);
		}
	});

	it("is not forgotten when another write of the row is answered first", async () => {
		const api = world.start();
		await create(api);
		await use(api);
		let arrive: () => void = () => undefined;
		world.road = new Promise((done) => {
			arrive = done;
		});
		const slow = edit(api, "fun", "edit-1");
		await new Promise((done) => setTimeout(done, 5));
		world.road = Promise.resolve();
		await edit(api, "work", "edit-2");
		world.fate = "answer lost";
		arrive();
		await failing(slow);
		await use(world.start());
		// It was saved last.
		expect(category()).toBe("fun");
	});

	it("leaves no note behind once no retry and no undo can ask for one", async () => {
		const api = world.start();
		await create(api);
		await edit(api, "fun");
		await use(api);
		expect(world.notes.size).toBeGreaterThan(0);
		world.clock += IDEMPOTENCY_TTL_MS + 1;
		await create(api, "f", "tap-2");
		await use(api);
		const left = [...world.notes.keys()];
		expect(left).toEqual(["link:tap-2"]);
	});

	it("stays when an undo never reached the server, and goes back when only its answer was lost", async () => {
		const api = world.start();
		await create(api);
		const { undo: token } = await edit(api, "fun");
		await use(api);
		world.fate = "never arrives";
		await failing(undo(api, token, "undo-1"));
		world.clock += MAY_ARRIVE_MS;
		await use(world.start());
		expect(category()).toBe("fun");
		world.fate = "answer lost";
		await failing(undo(world.start(), token, "undo-2"));
		await use(world.start());
		expect(category()).toBe("food");
	});

	it("stays while nobody here can read it, unless another one is picked, and the undo of that names it again", async () => {
		const api = world.start();
		await create(api);
		await use(api);
		world.unread.add("food");
		const rest = { ...EXPENSE, id: "e" };
		const said = await api["shared-expenses"].update(rest);
		await use(api);
		expect(category()).toBe("food");
		await undo(api, said.undo, "undo-1");
		await edit(api, "food", "edit-same");
		await use(api);
		expect(category()).toBe("food");
		expect(await api["shared-expenses"].get({ id: "e" })).toMatchObject({
			category: { id: "food", name: "" },
		});
		const { undo: token } = await edit(api, "fun", "edit-other");
		await use(api);
		expect(category()).toBe("fun");
		await undo(api, token, "undo-2");
		await use(api);
		expect(category()).toBe("food");
	});

	it("is taken off by an edit that says none once it was picked, though the row still names one nobody can read", async () => {
		const api = world.start();
		await create(api);
		await use(api);
		world.unread.add("food");
		await edit(api, "fun", "edit-1");
		const rest = { ...EXPENSE, id: "e" };
		await api["shared-expenses"].update(rest);
		await use(api);
		expect(category()).toBeNull();
	});

	it("is laid over what the server answers", async () => {
		const api = world.start();
		await create(api);
		await use(api);
		expect(await api["shared-expenses"].get({ id: "e" })).toMatchObject({
			category: { id: "food" },
		});
	});
});

describe("a shared save", () => {
	it("answers before the sync ends, and shows its category to a screen that reads right after", async () => {
		const api = world.start();
		let open: () => void = () => undefined;
		world.gate = new Promise((done) => {
			open = done;
		});
		await create(api);
		expect(category()).toBeUndefined();
		// The server's answer about the row, with the category the phone still holds.
		expect(await api["shared-expenses"].get({ id: "e" })).toMatchObject({
			category: { id: "food" },
		});
		// The phone's own rows: the read waits for the ones it is about.
		const list = api.expenses.list({ limit: 1 });
		open();
		expect(await list).toEqual({ items: [{ id: "e", category: "food" }] });
	});

	it("is read back by a sync that starts after it, not by one that was running", async () => {
		const api = world.start();
		world.fate = "answer lost";
		await failing(create(api, "other", "tap-0"));
		world.fate = "answered";
		let end: () => void = () => undefined;
		world.tail = new Promise((done) => {
			end = done;
		});
		// This one has read the server when the save comes.
		await use(api);
		await create(api);
		const list = api.expenses.list({ limit: 9 });
		end();
		expect(await list).toMatchObject({
			items: expect.arrayContaining([{ id: "e", category: "food" }]),
		});
	});

	it("holds a screen up for a moment only when the sync does not end", async () => {
		const api = world.start();
		world.gate = new Promise(() => undefined);
		await create(api);
		vi.useFakeTimers();
		try {
			const list = api.expenses.list({ limit: 1 });
			await vi.advanceTimersByTimeAsync(WAIT_MS);
			expect(await list).toEqual({ items: [] });
		} finally {
			vi.useRealTimers();
		}
	});
});
