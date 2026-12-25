import { cipherFake } from "../../test/cipherFake";
import { removeDir, tempDir } from "../../test/nodeSqlite";
import { fileOf, startAccount } from "../../test/storeDisk";
import { createMemoryStore, type KeyValueStore, ValueDamaged } from "./store";

// `swap` and `entries` of the phone's store, on the disk and in memory. The
// app and a background task may each have the store open in a JS context of its
// own, so a swap has to be one step for both.

const SCOPE = "https://s|u1";
let dir: string;
let phone: ReturnType<typeof cipherFake>;
beforeEach(() => {
	dir = tempDir();
	phone = cipherFake(dir);
});
afterEach(() => removeDir(dir));
const start = async (): Promise<KeyValueStore> =>
	(await startAccount(phone, SCOPE)).durable;

describe.each([
	["on the disk", start],
	["in memory", async () => createMemoryStore()],
])("a store %s", (_where, make) => {
	it("swaps a value only for the one it holds, and tells", async () => {
		const store = await make();
		expect(await store.swap("a", "x", "1")).toBe(false);
		expect(await store.get("a")).toBeNull();
		expect(await store.swap("a", null, "1")).toBe(true);
		expect(await store.swap("a", null, "2")).toBe(false);
		expect(await store.swap("a", "2", "3")).toBe(false);
		expect(await store.get("a")).toBe("1");
		expect(await store.swap("a", "1", "3")).toBe(true);
		expect(await store.get("a")).toBe("3");
	});

	it("gives what a prefix holds with its values, in order, and nothing beside it", async () => {
		const store = await make();
		await store.commit([
			["row:b", "2"],
			["row:a", "1"],
			["row:\u{1F35D}", "3"],
			["row", "no"],
			["rox", "no"],
			["ro", "no"],
		]);
		expect(await store.entries("row:")).toEqual([
			["row:a", "1"],
			["row:b", "2"],
			["row:\u{1F35D}", "3"],
		]);
		expect(await store.entries("other:")).toEqual([]);
	});
});

it("of two contexts that take one place, one gets it and the other hears", async () => {
	const [app, task] = [await start(), await start()];
	await app.set("ready", "1");
	const took = await Promise.all([
		app.swap("action:1", null, "app"),
		task.swap("action:1", null, "task"),
	]);
	expect(took.filter(Boolean)).toHaveLength(1);
	expect(await app.get("action:1")).toBe(took[0] ? "app" : "task");
	expect(await task.get("action:1")).toBe(took[0] ? "app" : "task");
	// Each is one statement: nothing of the other's comes in between.
	const swaps = phone.statements.flat().filter((s) => s.includes("RETURNING"));
	expect(swaps).toHaveLength(2);
});

describe("a damaged row", () => {
	const long = "Secret lunch ".repeat(200);

	it("in the cache makes the file start over, empty", async () => {
		const { cache } = await startAccount(phone, SCOPE);
		await cache.set("row:1", long);
		phone.damage(fileOf(phone, SCOPE, "cache"), "row:1", "cut");
		const again = await startAccount(phone, SCOPE);
		expect(await again.cache.entries("row:")).toEqual([]);
	});

	it.each([
		["cut", "cut" as const],
		["unreadable", "error" as const],
	])(
		"in the durable file is named by `entries` when it is %s, and the others can be read",
		async (_what, how) => {
			const store = await start();
			for (const key of ["row:1", "row:2", "row:3"]) await store.set(key, long);
			phone.damage(fileOf(phone, SCOPE), "row:2", how);
			const again = await start();
			await expect(again.entries("row:")).rejects.toMatchObject({
				name: "ValueDamaged",
				key: "row:2",
			});
			expect(await again.get("row:1")).toBe(long);
			expect(await again.get("row:3")).toBe(long);
		},
	);

	it.each(["cut", "error", "stuck"] as const)(
		"(%s) is no other value to `swap`: it rejects like `get`, and changes nothing",
		async (how) => {
			await (await start()).set("row:1", long);
			phone.damage(fileOf(phone, SCOPE), "row:1", how);
			const store = await start();
			// A row that only refuses a change still reads: then there is a change to refuse.
			const froms = how === "stuck" ? [long] : [long, "other", null];
			for (const from of froms)
				await expect(store.swap("row:1", from, "new")).rejects.toThrow(
					ValueDamaged,
				);
			expect(await store.keys("row:")).toEqual(["row:1"]);
		},
	);
});
