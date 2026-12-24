import { existsSync } from "node:fs";
import { join } from "node:path";
import { memoryStore } from "@retrospend/device-sync";
import { cipherFake } from "../../test/cipherFake";
import { removeDir, tempDir } from "../../test/nodeSqlite";
import { engineFileName, engineScope } from "../data/engine-db/names";
import { openEncrypted } from "../data/engine-db/open";
import { readIndex } from "../data/engine-db/secrets";
import { openCacheDb } from "./cache-db";

const SCOPE = engineScope("https://money.example.test", "u1");
let dir: string;
let phone: ReturnType<typeof cipherFake>;
beforeEach(() => {
	dir = tempDir();
	phone = cipherFake(dir);
});
afterEach(() => removeDir(dir));
const open = () => openCacheDb(phone.deps, SCOPE, memoryStore);

it("P27: keeps entries in the account's encrypted file, across a restart, and lists it for the sweep", async () => {
	const first = await open();
	await first.cache.commit([
		["record:a", "1"],
		["record:b", "2"],
		["feed", "x"],
	]);
	await first.cache.commit([
		["record:a", null],
		["record:b", "3"],
	]);
	first.close();
	const again = await open();
	expect(await again.cache.entries("record:")).toEqual([["record:b", "3"]]);
	expect(await again.cache.entries("")).toHaveLength(2);
	again.close();
	// The key came first on every connection.
	for (const seen of phone.statements)
		expect(seen[0]).toMatch(/^PRAGMA key = /);
	expect(await readIndex(phone.secrets)).toEqual([SCOPE]);
});

it("writes all of a commit or none of it", async () => {
	const { cache, close } = await open();
	await cache.commit([["record:a", "1"]]);
	await expect(
		cache.commit([
			["record:a", "2"],
			["record:b", undefined as never],
		]),
	).rejects.toThrow();
	expect(await cache.entries("")).toEqual([["record:a", "1"]]);
	close();
});

it("belongs to one opener: another connection cannot open it until it is closed", async () => {
	const first = await open();
	// The fake waits as long as SQLite would, which is not at all here.
	await expect(open()).rejects.toThrow(/lock/i);
	first.close();
	(await open()).close();
});

it("takes the place of the old engine's file, of which nothing is left", async () => {
	const old = await openEncrypted(phone.deps, SCOPE);
	old?.exec("CREATE TABLE expenses (id TEXT, row TEXT)");
	old?.run("INSERT INTO expenses VALUES (?, ?)", ["e1", "Secret lunch"]);
	old?.close();
	const key = [...phone.secrets.values].find(([k]) => k.includes(SCOPE))?.[1];
	const { cache, close } = await open();
	expect(await cache.entries("")).toEqual([]);
	close();
	const now = [...phone.secrets.values].find(([k]) => k.includes(SCOPE))?.[1];
	expect(now).toBeTruthy();
	expect(now).not.toBe(key);
	const db = phone.deps.openFile(engineFileName(SCOPE));
	db.exec(`PRAGMA key = "x'${now}'"`);
	expect(db.all("SELECT name FROM sqlite_master WHERE type = 'table'")).toEqual(
		[{ name: "protected_cache" }],
	);
	db.close();
});

it("keeps the rows in memory and leaves no file when the build has no cipher", async () => {
	phone = cipherFake(dir, { cipher: false });
	const { cache, close } = await open();
	await cache.commit([["record:a", "1"]]);
	expect(await cache.entries("")).toEqual([["record:a", "1"]]);
	close();
	expect(existsSync(join(dir, engineFileName(SCOPE)))).toBe(false);
});
