import { join } from "node:path";
import { LeaseLost } from "@retrospend/device-server/sync-next";
import type { SqlDriver } from "@/data/engine-db/driver";
import { createKvFile, fill } from "@/data/kv-file";
import { createMemoryStore } from "@/data/store";
import { cacheStoreContract } from "../../test/cacheStoreContract";
import { cipherFake } from "../../test/cipherFake";
import { nodeDriver, removeDir, tempDir } from "../../test/nodeSqlite";
import { fileOf, startAccount } from "../../test/storeDisk";
import { cachePart, clearCachePart } from "./cache-part";

const SCOPE = "https://s|u1";
let dir: string;
let files = 0;
beforeEach(() => {
	dir = tempDir();
});
afterEach(() => removeDir(dir));

/** One file with a connection for each opener; `change` patches one's driver. */
function cacheFile() {
	const path = () => join(dir, `cache-${files}.db`);
	files += 1;
	const at = path();
	return (change: (db: SqlDriver) => Partial<SqlDriver> = () => ({})) =>
		createKvFile(
			async () => {
				const db = nodeDriver(at);
				fill(db, []);
				return { ...db, ...change(db) };
			},
			{ log: () => undefined },
		);
}

cacheStoreContract("the account's cache file, two connections", () => {
	const connect = cacheFile();
	return { open: async () => cachePart(connect(), SCOPE) };
});
cacheStoreContract("the store in memory", () => {
	const store = createMemoryStore();
	return { open: async () => cachePart(store, SCOPE) };
});

it("a write that slept before it began is refused by what landed meanwhile", async () => {
	const connect = cacheFile();
	const task = cachePart(connect(), SCOPE);
	const app = cachePart(
		connect((db) => ({
			runAsync: async (sql, params) => {
				if (sql.startsWith("BEGIN")) await task.commit([["account", "new"]], 2);
				return db.runAsync(sql, params);
			},
		})),
		SCOPE,
	);
	await expect(app.commit([["account", "old"]], 1)).rejects.toBeInstanceOf(
		LeaseLost,
	);
	expect(await task.entries("")).toEqual([["account", "new"]]);
});

it("nobody writes between the look at the kept turn and the rows", async () => {
	const connect = cacheFile();
	const task = cachePart(connect(), SCOPE);
	let meanwhile: Promise<unknown> | null = null;
	const app = cachePart(
		connect((db) => ({
			allAsync: async (sql, params) => {
				const rows = await db.allAsync(sql, params);
				meanwhile ??= task.commit([["account", "new"]], 2).then(
					() => "landed",
					() => "locked out",
				);
				await meanwhile;
				return rows as never;
			},
		})),
		SCOPE,
	);
	await app.commit([["account", "old"]], 1);
	expect(await meanwhile).toBe("locked out");
	await task.commit([["account", "new"]], 2);
	expect(await task.entries("")).toEqual([["account", "new"]]);
});

it("of two that write at once, the second waits for the first instead of failing", async () => {
	const connect = cacheFile();
	const sleep = () => new Promise((done) => setTimeout(done, 5));
	let looked = 0;
	const opener = () =>
		cachePart(
			connect((db) => ({
				// As SQLite's busy_timeout: it waits for a lock, but not for one that a
				// transaction needs beside what it has read already.
				runAsync: async (sql, params) => {
					for (let tries = 0; ; tries++)
						try {
							return await db.runAsync(sql, params);
						} catch (error) {
							const waits = /^(BEGIN|COMMIT)/.test(sql);
							if (!waits || tries > 100) throw error;
							await sleep();
						}
				},
				// Both look at the turn before either writes, if they can.
				allAsync: async (sql, params) => {
					const rows = await db.allAsync(sql, params);
					looked += 1;
					for (let n = 0; n < 10 && looked < 2; n++) await sleep();
					return rows as never;
				},
			})),
			SCOPE,
		);
	const [app, task] = [opener(), opener()];
	expect(
		await Promise.allSettled([
			app.commit([["account", "old"]], 1),
			task.commit([["account", "new"]], 2),
		]),
	).toMatchObject([{ status: "fulfilled" }, { status: "fulfilled" }]);
	expect(await app.entries("")).toEqual([["account", "new"]]);
});

it("is one account's alone, and a clear leaves its turn in place", async () => {
	const store = createMemoryStore();
	const [mine, other] = [
		cachePart(store, SCOPE),
		cachePart(store, "https://s|u2"),
	];
	await store.set(`cache:${SCOPE}:home`, "read");
	await mine.commit([["row", "1"]], 5);
	await other.commit([["row", "2"]], 1);
	await clearCachePart(store, SCOPE);
	expect(await mine.entries("")).toEqual([]);
	expect(await other.entries("")).toEqual([["row", "2"]]);
	expect(await store.get(`cache:${SCOPE}:home`)).toBe("read");
	await expect(mine.commit([["row", "0"]], 4)).rejects.toBeInstanceOf(
		LeaseLost,
	);
	await mine.commit([["row", "3"]], 5);
	expect(await mine.entries("")).toEqual([["row", "3"]]);
});

it("a cache made anew because its file was damaged starts with no turn", async () => {
	const phone = cipherFake(dir);
	const { cache } = await startAccount(phone, SCOPE);
	await cachePart(cache, SCOPE).commit([["row", "1"]], 9);
	await expect(
		cachePart(cache, SCOPE).commit([["row", "0"]], 1),
	).rejects.toBeInstanceOf(LeaseLost);
	phone.damage(fileOf(phone, SCOPE, "cache"), `protectedRows:${SCOPE}:row`);
	const again = cachePart((await startAccount(phone, SCOPE)).cache, SCOPE);
	expect(await again.entries("")).toEqual([]);
	await again.commit([["row", "2"]], 1);
	expect(await again.entries("")).toEqual([["row", "2"]]);
});
