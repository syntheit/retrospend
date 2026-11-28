/**
 * The phone's wire for a queued category write (@retrospend/api-client
 * category-wire.ts) over the real v1 routes: what the device booked over a
 * pull is sent under its own id with the version it saw, the answer's version
 * is the category's own (the device never counts the server's), and a fresh
 * pull holds the booked row equal under the compare the phone runs on an acked
 * write (write-parity.ts `compareEntry`). A stale version is 409
 * category_changed with nothing written, a name another category holds is a
 * plain 409 conflict, and a taken id is 409 id_taken. A rename names `name`
 * and moves the version even when the text is the same; an edit that names no
 * name and changes nothing leaves it.
 * Hand-derived: a new category is version 0; a color and count-default edit
 * moves it once (the trigger), a rename once more (the SQL increment), and the
 * revert of an edit moves it again.
 */
import { randomUUID } from "node:crypto";
import type { RetrospendClient } from "@retrospend/api-client";
import { dispatchCategory } from "@retrospend/api-client/category-wire";
import { contract } from "@retrospend/api-contract";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { expectBody } from "~/server/api/v1/core/__tests__/harness";
import {
	expectedCounts,
	newDevice,
	pullAll,
	rotatingClient,
} from "~/test/parity/pull";
import { adminDb } from "~/test/pg-harness";
import type { Prisma } from "~prisma";
import {
	type BookedWrite,
	bookIn,
	type WriteOp,
} from "../../../../packages/engine/src/device/book";
import { readOverlaid } from "../../../../packages/engine/src/device/pending";
import type { MemoryStore } from "../../../../packages/engine/src/memory-store";
import { compareEntry } from "../../../../packages/engine/src/write-parity";
import { arsUser, setRates, v1For } from "./recurring-write-kit";

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));

// An expense needs a rate to be filed: ARS at blue 1,545 from three days back.
let others: Prisma.ExchangeRateCreateManyInput[] = [];

beforeAll(async () => {
	others = await adminDb.exchangeRate.findMany();
	const day = new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 10);
	await setRates([[day, "ARS", "blue", "1545"]]);
});

afterAll(async () => {
	await adminDb.exchangeRate.deleteMany({});
	await adminDb.exchangeRate.createMany({ data: others });
});

const optionsFor = (key: string) =>
	({
		context: { idempotencyKey: key },
		signal: new AbortController().signal,
	}) as never;

/** A user with one pulled category "Food" (counted by default), and the client the phone sends with. */
async function world() {
	const me = await arsUser();
	const v1 = await v1For(me);
	const food = randomUUID();
	await expectBody(
		await v1("POST", "/categories", { id: food, name: "Food", color: "teal" }),
		contract.categories.create,
		201,
	);
	return { me, v1, food, api: rotatingClient(me) as RetrospendClient };
}

async function pulled(me: string): Promise<MemoryStore> {
	const device = await newDevice(me);
	await pullAll(device, await expectedCounts(me), { shares: false });
	return device.store;
}

/** The device books `op` over a pull, as the phone does (nothing is kept), and wraps it as an outbox entry. */
async function queued(
	store: MemoryStore,
	kind: "create" | "update",
	op: WriteOp,
	targetId: string,
) {
	const bookedAt = Date.now();
	const booked: BookedWrite = await readOverlaid(store, [], 0, (tx) =>
		bookIn(tx, op, {}, bookedAt),
	);
	const body = (op as unknown as { body: Record<string, unknown> }).body;
	return {
		booked,
		entry: {
			clientId: randomUUID(),
			entity: "categories",
			kind,
			targetId,
			baseVersion: booked.categoryBase
				? String(booked.categoryBase.version)
				: null,
			payload: body,
		} as never,
	};
}

const row = (id: string) =>
	adminDb.category.findUniqueOrThrow({ where: { id } });

describe("a category write sent over the real routes", () => {
	it("a new category goes out under its own id at version 0 and compares equal after a pull", async () => {
		const { me, api } = await world();
		const store = await pulled(me);
		const id = randomUUID();
		const { booked, entry } = await queued(
			store,
			"create",
			{
				kind: "categoryCreate",
				body: {
					id,
					name: "Gifts",
					color: "pink",
					kind: "income",
					excludeByDefault: true,
				},
			},
			id,
		);
		const sent = await dispatchCategory(api, entry, optionsFor("k-create"));
		expect(sent.version).toBe("0");
		expect(sent.undo).not.toBe("");
		const made = await row(id);
		expect(made).toMatchObject({
			kind: "INCOME",
			color: "pink",
			excludeByDefault: true,
			version: 0,
		});
		const live = await pulled(me);
		expect(
			compareEntry(live.snapshot(), booked.changes, {
				bookedAt: booked.bookedAt,
				version: sent.version,
			}),
		).toEqual([{ id, outcome: "match" }]);
	});

	it("an edit names the version it saw, adopts the answered one, and compares equal after a pull", async () => {
		const { me, food, api } = await world();
		const store = await pulled(me);
		const { booked, entry } = await queued(
			store,
			"update",
			{
				kind: "categoryUpdate",
				body: { id: food, color: "red", excludeByDefault: true },
			},
			food,
		);
		const sent = await dispatchCategory(api, entry, optionsFor("k-edit"));
		const after = await row(food);
		// One trigger bump for a color and a count default together: the answer's, not the device's count.
		expect(sent.version).toBe(String(after.version));
		expect(after.version).toBe((booked.categoryBase?.version ?? -1) + 1);
		expect(after).toMatchObject({ color: "red", excludeByDefault: true });
		const live = await pulled(me);
		expect(
			compareEntry(live.snapshot(), booked.changes, {
				bookedAt: booked.bookedAt,
				version: sent.version,
			}),
		).toEqual([{ id: food, outcome: "match" }]);
	});

	it("a rename names `name` and moves the version once more; an edit that names no name and changes nothing leaves it", async () => {
		const { me, food, api } = await world();
		const store = await pulled(me);
		const before = (await row(food)).version;
		// A toggle to the value it already has, with no name: nothing moves.
		const same = await queued(
			store,
			"update",
			{ kind: "categoryUpdate", body: { id: food, excludeByDefault: false } },
			food,
		);
		expect(
			(await dispatchCategory(api, same.entry, optionsFor("k-same"))).version,
		).toBe(String(before));
		// A name sent is a rename, even with the same text.
		const renamed = await queued(
			store,
			"update",
			{ kind: "categoryUpdate", body: { id: food, name: "Food" } },
			food,
		);
		expect(
			(await dispatchCategory(api, renamed.entry, optionsFor("k-name")))
				.version,
		).toBe(String(before + 1));
	});

	it("never sends a kind: an edit whose payload names one is not refused", async () => {
		const { food, api } = await world();
		const entry = {
			clientId: randomUUID(),
			entity: "categories",
			kind: "update",
			targetId: food,
			baseVersion: "0",
			payload: { id: food, color: "red", kind: "income" },
		} as never;
		await dispatchCategory(api, entry, optionsFor("k-kind"));
		expect(await row(food)).toMatchObject({ color: "red", kind: "EXPENSE" });
	});

	it("an edit chained after the create rests on the create's answered version", async () => {
		const { me, api } = await world();
		const store = await pulled(me);
		const id = randomUUID();
		const create = await queued(
			store,
			"create",
			{ kind: "categoryCreate", body: { id, name: "Gifts", color: "pink" } },
			id,
		);
		const made = await dispatchCategory(api, create.entry, optionsFor("k-c"));
		const edit = {
			clientId: randomUUID(),
			entity: "categories",
			kind: "update",
			targetId: id,
			// The outbox writes the predecessor's answer into the chained entry.
			baseVersion: made.version,
			payload: { id, excludeByDefault: true },
		} as never;
		const sent = await dispatchCategory(api, edit, optionsFor("k-e"));
		expect(sent.version).toBe("1");
	});
});

describe("a write against a category that moved, or a name or id taken, writes nothing", () => {
	const problem = (error: unknown) =>
		error as { status?: number; code?: string };

	it("another device's edit moved the version: 409 category_changed", async () => {
		const { me, v1, food, api } = await world();
		const store = await pulled(me);
		const { entry } = await queued(
			store,
			"update",
			{ kind: "categoryUpdate", body: { id: food, excludeByDefault: true } },
			food,
		);
		await expectBody(
			await v1("PATCH", `/categories/${food}`, { color: "blue" }),
			contract.categories.update,
		);
		const error = await dispatchCategory(
			api,
			entry,
			optionsFor("k-stale"),
		).catch(problem);
		expect(error).toMatchObject({ status: 409, code: "category_changed" });
		expect(await row(food)).toMatchObject({
			color: "blue",
			excludeByDefault: false,
		});
	});

	it("a name another category holds is a plain conflict, on a create and on a rename", async () => {
		const { me, v1, food, api } = await world();
		const foodBefore = await row(food);
		// Pulled before the other category exists: the device cannot see the name is taken.
		const store = await pulled(me);
		const other = randomUUID();
		await expectBody(
			await v1("POST", "/categories", {
				id: other,
				name: "Travel",
				color: "sky",
			}),
			contract.categories.create,
			201,
		);
		const id = randomUUID();
		const create = await queued(
			store,
			"create",
			{ kind: "categoryCreate", body: { id, name: "Travel", color: "pink" } },
			id,
		);
		expect(
			await dispatchCategory(api, create.entry, optionsFor("k-t1")).catch(
				problem,
			),
		).toMatchObject({ status: 409, code: "conflict" });
		expect(await adminDb.category.count({ where: { id } })).toBe(0);
		const rename = await queued(
			store,
			"update",
			{ kind: "categoryUpdate", body: { id: food, name: "Travel" } },
			food,
		);
		expect(
			await dispatchCategory(api, rename.entry, optionsFor("k-t2")).catch(
				problem,
			),
		).toMatchObject({ status: 409, code: "conflict" });
		// The stored bytes are as they were: nothing was written (sealed or not).
		expect((await row(food)).name).toBe(foodBefore.name);
	});

	it("an id the account already holds is 409 id_taken, and the first row is left as it was", async () => {
		const { food, api } = await world();
		const foodBefore = await row(food);
		// Built by hand: the device would refuse the id at booking, the server must too.
		const entry = {
			clientId: randomUUID(),
			entity: "categories",
			kind: "create",
			targetId: food,
			baseVersion: null,
			payload: { id: food, name: "Other", color: "pink" },
		} as never;
		expect(
			await dispatchCategory(api, entry, optionsFor("k-id")).catch(problem),
		).toMatchObject({ status: 409, code: "id_taken" });
		expect((await row(food)).name).toBe(foodBefore.name);
	});
});

describe("taking a sent category write back with the answer's token", () => {
	it("a create is taken back while nothing holds it, and refused while an expense is filed in it", async () => {
		const { me, v1, api } = await world();
		const store = await pulled(me);
		const make = async (name: string) => {
			const id = randomUUID();
			const { entry } = await queued(
				store,
				"create",
				{ kind: "categoryCreate", body: { id, name, color: "pink" } },
				id,
			);
			return { id, sent: await dispatchCategory(api, entry, optionsFor(id)) };
		};
		const empty = await make("Empty");
		await api.categories.undo({ token: empty.sent.undo }, optionsFor("u1"));
		expect(await adminDb.category.count({ where: { id: empty.id } })).toBe(0);
		const held = await make("Held");
		const filed = await v1("POST", "/expenses", {
			id: randomUUID(),
			title: "Gift",
			amount: "20",
			currency: "ARS",
			date: new Date().toISOString().slice(0, 10),
			categoryId: held.id,
		});
		expect(filed.status).toBe(201);
		const refused = await api.categories
			.undo({ token: held.sent.undo }, optionsFor("u2"))
			.catch((e: unknown) => e as { status?: number });
		expect(refused).toMatchObject({ status: 409 });
		expect(await adminDb.category.count({ where: { id: held.id } })).toBe(1);
	});

	it("an edit is taken back through the revert, which moves the version again", async () => {
		const { me, food, api } = await world();
		const store = await pulled(me);
		const { entry } = await queued(
			store,
			"update",
			{ kind: "categoryUpdate", body: { id: food, color: "red" } },
			food,
		);
		const sent = await dispatchCategory(api, entry, optionsFor("k-ed"));
		await api.categories.undo({ token: sent.undo }, optionsFor("k-ed-undo"));
		const after = await row(food);
		expect(after.color).toBe("teal");
		expect(after.version).toBe(Number(sent.version) + 1);
	});
});
