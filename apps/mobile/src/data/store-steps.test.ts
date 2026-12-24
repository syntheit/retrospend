import { cipherFake } from "../../test/cipherFake";
import { removeDir, tempDir } from "../../test/nodeSqlite";
import { CACHE_FILE, createDeviceStore, DURABLE_FILE } from "./device-store";
import { createMemoryStore, type KeyValueStore, ValueDamaged } from "./store";

// `swap` and `entries` of the phone's store, on the disk and in memory. The
// app and a background task may each have the store open in a JS context of its
// own, so a swap has to be one step for both.

let dir: string;
let phone: ReturnType<typeof cipherFake>;
beforeEach(() => {
	dir = tempDir();
	phone = cipherFake(dir);
});
afterEach(() => removeDir(dir));
let process = 0;
const start = (): KeyValueStore =>
	createDeviceStore(phone.deps, {
		allowPlain: false,
		process: ++process,
		report: () => undefined,
	}).store;

describe.each([
	["on the disk", start],
	["in memory", createMemoryStore],
])("a store %s", (_where, make) => {
	it("swaps a value only for the one it holds, and tells", async () => {
		const store = make();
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
		const store = make();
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
	const [app, task] = [start(), start()];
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

it("a protected account's rows are in the cache file, its actions in the durable one", async () => {
	const store = start();
	await store.commit([["protectedRows:s:record:1", "Secret lunch"]]);
	await store.set("protected:s:action:1", "Secret taxi");
	const held = (file: string) => {
		const db = phone.deps.openFile(file);
		db.exec(`PRAGMA key = "x'${phone.files.get(file)}'"`);
		const rows = db.all<{ key: string }>("SELECT key FROM storage");
		db.close();
		return rows.map((r) => r.key).filter((k) => k.startsWith("protected"));
	};
	expect(held(CACHE_FILE)).toEqual(["protectedRows:s:record:1"]);
	expect(held(DURABLE_FILE)).toEqual(["protected:s:action:1"]);
});

it("a damaged row does not come back cut: the cache starts over, the durable file says so", async () => {
	const long = "Secret lunch ".repeat(200);
	const store = start();
	await store.set("protectedRows:s:record:1", long);
	await store.set("protected:s:action:1", long);
	phone.damage(CACHE_FILE, "protectedRows:s:record:1", "cut");
	phone.damage(DURABLE_FILE, "protected:s:action:1", "cut");
	const again = start();
	expect(await again.entries("protectedRows:")).toEqual([]);
	await expect(again.entries("protected:")).rejects.toThrow(ValueDamaged);
});
