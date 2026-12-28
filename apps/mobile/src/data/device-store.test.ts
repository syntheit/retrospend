import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { entryOutbox } from "@/features/entry/send";
import { sha256Hex } from "@/lib/origin-key";
import { type CipherFake, cipherFake } from "../../test/cipherFake";
import { nodeDriver, removeDir, tempDir } from "../../test/nodeSqlite";
import { fileOf, rowsIn, seedPlain, startStore } from "../../test/storeDisk";
import {
	accountFile,
	accountKeyName,
	asideNote,
	DEVICE_FILE,
	DEVICE_KEY,
	LEFT,
	LOCK_FILE,
	type PhoneStore,
	type StoreDeps,
} from "./device-store";
import type { SqlDriver, SqlValue } from "./engine-db/driver";
import { createOutbox } from "./outbox";
import { createScreenChoices } from "./screen-choices";
import { AccountGone, StoreNotReady, ValueDamaged } from "./store";
import { PLAIN_FILE } from "./store-move";
import { flushOutbox } from "./sync";

// The phone's store (device-store.ts, kv-file.ts, store-move.ts) on a fake
// disk with a fake keystore: one key and two files per account.

jest.mock("@/lib/origin-key", () => {
	const real = jest.requireActual("@/lib/origin-key");
	return { ...real, sha256Hex: jest.fn(real.sha256Hex) };
});

const NOW = new Date("2026-10-15T15:00:00.000Z");
const SCOPE = "https://s|u1";
const OTHER = "https://s|u2";
const WHO = { baseUrl: "https://s", meId: "u1" };
const ENTRY = `outbox:${SCOPE}:0000000001:a`;
const THEIRS = `outbox:${OTHER}:0000000001:b`;

let dir: string;
const lost = jest.fn();
beforeEach(() => {
	jest.useFakeTimers({ now: NOW });
	dir = tempDir();
	lost.mockClear();
});
afterEach(() => {
	jest.useRealTimers();
	jest.restoreAllMocks();
	removeDir(dir);
});
type Phone = CipherFake;
const newPhone = (): Phone => cipherFake(dir);
const start = (phone: { deps: StoreDeps }, allowPlain = false) =>
	startStore(phone, lost, allowPlain);
const queueOf = async (phone: Phone, scope = SCOPE) =>
	(await start(phone).createAccount(scope)).durable;
const keyItem = (phone: Phone, scope = SCOPE) =>
	phone.secrets.values.get(accountKeyName(scope));
const files = () => readdirSync(dir);
const accountFiles = () => files().filter((f) => /-(queue|cache)\.db$/.test(f));

/** Two accounts with an unsent change each, and reads. */
async function twoAccounts() {
	const phone = newPhone();
	const store = start(phone);
	for (const [scope, key] of [
		[SCOPE, ENTRY],
		[OTHER, THEIRS],
	] as const) {
		const { durable, cache } = await store.createAccount(scope);
		await durable.set(key, "Secret taxi");
		await cache.set(`cache:${scope}:home`, "Secret lunch");
	}
	await store.setSignedIn(WHO);
	return phone;
}
/** The other account as it was, and usable. */
async function othersStand(phone: Phone) {
	const other = await start(phone).accountStore(OTHER);
	expect(await other?.durable.entries("")).toEqual([[THEIRS, "Secret taxi"]]);
	expect(await other?.cache.keys("")).toEqual([`cache:${OTHER}:home`]);
}
/** The phone's calls, some of them changed. */
const changed = (phone: Phone, over: Partial<StoreDeps>): Phone => ({
	...phone,
	deps: { ...phone.deps, ...over },
});
/** The phone with some calls on one file changed. */
const patched = (
	phone: Phone,
	file: string,
	change: (driver: SqlDriver) => Partial<SqlDriver>,
): Phone =>
	changed(phone, {
		openFile: (name) => {
			const driver = phone.deps.openFile(name);
			return name === file ? { ...driver, ...change(driver) } : driver;
		},
	});
const full = () => Object.assign(new Error("disk is full"), { errcode: 13 });

/**
 * The phone's calls until the `at`th, where the process dies: every later one
 * fails. `steps` counts them.
 */
function dying(phone: Phone, at: number) {
	const { deps } = phone;
	const count = { steps: 0 };
	const open: SqlDriver[] = [];
	const step = () => {
		count.steps += 1;
		if (count.steps >= at) throw new Error("died");
	};
	const secret =
		<A extends unknown[], T>(call: (...args: A) => Promise<T>) =>
		async (...args: A) => {
			step();
			return call(...args);
		};
	const dead = changed(phone, {
		secrets: {
			get: secret(deps.secrets.get),
			set: secret(deps.secrets.set),
			delete: secret(deps.secrets.delete),
		},
		openFile: (name) => {
			step();
			const driver = deps.openFile(name);
			open.push(driver);
			return {
				...driver,
				exec: (sql) => {
					step();
					driver.exec(sql);
				},
				all: (sql, params) => {
					step();
					return driver.all(sql, params);
				},
				runMany: (sql, lists) => {
					driver.runMany(sql, lists.slice(0, 1));
					step();
					driver.runMany(sql, lists.slice(1));
				},
				runAsync: async (sql, params) => {
					step();
					await driver.runAsync(sql, params);
				},
			};
		},
		deleteFile: (name) => {
			count.steps += 1;
			return count.steps < at && deps.deleteFile(name);
		},
		renameFile: (name, to) => {
			step();
			deps.renameFile(name, to);
		},
	});
	const end = () => {
		for (const driver of open)
			try {
				driver.close();
			} catch {
				// Closed already.
			}
	};
	return { dead, count, end };
}

describe("an account's store", () => {
	it("is two files under one key of its own, which the next start opens", async () => {
		const phone = await twoAccounts();
		const [mine, theirs] = [keyItem(phone), keyItem(phone, OTHER)];
		expect(mine).toMatch(/^[0-9a-f]{64}$/);
		expect(theirs).not.toBe(mine);
		for (const kind of ["queue", "cache"] as const)
			expect(phone.files.get(fileOf(phone, SCOPE, kind))).toBe(mine);
		expect(accountFiles()).toHaveLength(4);
		const again = await start(phone).accountStore(SCOPE);
		expect(await again?.durable.entries("")).toEqual([[ENTRY, "Secret taxi"]]);
		expect(await again?.cache.keys("")).toEqual([`cache:${SCOPE}:home`]);
		expect(lost).not.toHaveBeenCalled();
	});

	// An update that renames one no longer finds the key to its own files, and
	// the unsent changes in them. The id: `printf '%s' "$SCOPE" | sha256sum`,
	// its first 32 characters.
	it("has the names an earlier version of the app gave it", () => {
		const id = "2ba2afc5b14cfd2875ffd1017ad9de4d";
		expect(accountKeyName(SCOPE)).toBe(`retrospend.account.${id}`);
		// The key's own tag, from `printf key | sha256sum`.
		expect(accountFile(SCOPE, "key", "queue")).toBe(
			`retrospend-${id}-2c70e12b7a0646f9-queue.db`,
		);
		expect([DEVICE_FILE, DEVICE_KEY, LEFT]).toEqual([
			"retrospend-device.db",
			"retrospend.device.key",
			"left",
		]);
	});

	it("is only made by a sign-in: nobody else gets one, and nothing is written for them", async () => {
		const phone = newPhone();
		expect(await start(phone).accountStore(SCOPE)).toBeNull();
		expect(await start(phone).signedInAccount()).toBeNull();
		expect(accountFiles()).toEqual([]);
		expect(keyItem(phone)).toBeUndefined();
	});

	it("whichever step the app dies at while it is made, the next sign-in has it, and works", async () => {
		let steps = 0;
		for (let at = 1; ; at += 1) {
			removeDir(dir);
			dir = tempDir();
			const phone = newPhone();
			await start(phone).device.keys("");
			const { dead, count, end } = dying(phone, at);
			await start(dead)
				.createAccount(SCOPE)
				.catch(() => undefined);
			end();
			steps = count.steps;
			const { durable, cache } = await start(phone).createAccount(SCOPE);
			await durable.set("a", "1");
			await cache.set("b", "2");
			if (steps < at) break;
		}
		expect(steps).toBeGreaterThan(20);
	});

	it("is found by a background task through who is signed in", async () => {
		const phone = await twoAccounts();
		const task = await start(phone).signedInAccount();
		expect(task).toMatchObject({ ...WHO, scope: SCOPE });
		expect(await task?.store.durable.keys("")).toEqual([ENTRY]);
	});

	it("a locked keystore: a task gets nothing, and nothing is made or deleted", async () => {
		const phone = await twoAccounts();
		const before = [files(), [...phone.secrets.values]];
		phone.secrets.failing.get = true;
		await expect(start(phone).signedInAccount()).rejects.toThrow(StoreNotReady);
		phone.secrets.failing.get = false;
		expect([files(), [...phone.secrets.values]]).toEqual(before);
	});

	it("two JS contexts see each other's writes, and one device key is made when both open a new phone", async () => {
		const phone = newPhone();
		// One thread stands in for two here, so the second cannot wait its turn.
		const { openFile } = phone.deps;
		phone.deps.openFile = (name) => {
			const driver = openFile(name);
			return {
				...driver,
				exec: (sql) =>
					driver.exec(sql.replace("busy_timeout = 5000", "busy_timeout = 0")),
			};
		};
		const [app, task] = [start(phone), start(phone)];
		const [first, second] = await Promise.allSettled([
			app.device.set("from-app", "1"),
			task.device.set("from-task", "2"),
		]);
		expect(first.status).toBe("fulfilled");
		expect(second).toMatchObject({ reason: expect.any(StoreNotReady) });
		await task.device.set("from-task", "2");
		expect(await app.device.get("from-task")).toBe("2");
		expect(await task.device.get("from-app")).toBe("1");
		expect(phone.draws()).toBe(1);
	});

	it("a listing that does not name the phone's own files is not an empty phone", async () => {
		const phone = await twoAccounts();
		phone.secrets.values.delete(accountKeyName(SCOPE));
		const blind = changed(phone, { listFiles: () => [] });
		await expect(start(blind).createAccount(SCOPE)).rejects.toThrow(
			StoreNotReady,
		);
		expect(keyItem(phone)).toBeUndefined();
	});
});

describe("a key that reads as nothing", () => {
	it("once, and then is there again: nothing was lost or made", async () => {
		const phone = await twoAccounts();
		const key = keyItem(phone) ?? "";
		phone.secrets.values.delete(accountKeyName(SCOPE));
		const store = start(phone);
		await expect(store.accountStore(SCOPE)).rejects.toThrow(StoreNotReady);
		await store.sweepLeft();
		phone.secrets.values.set(accountKeyName(SCOPE), key);
		const mine = await store.accountStore(SCOPE);
		expect(await mine?.durable.keys("")).toEqual([ENTRY]);
		await othersStand(phone);
	});

	it("is no first sign-in while files are there; once the person has let them go, it is", async () => {
		const phone = await twoAccounts();
		phone.secrets.values.delete(accountKeyName(SCOPE));
		const before = files();
		const store = start(phone);
		await expect(store.createAccount(SCOPE)).rejects.toThrow(StoreNotReady);
		expect(files()).toEqual(before);
		expect(keyItem(phone)).toBeUndefined();
		await store.destroyAccount(SCOPE);
		const mine = await store.createAccount(SCOPE);
		expect(await mine.durable.keys("")).toEqual([]);
		await othersStand(phone);
	});

	it.each(["", "not a key"])(
		"text that is no key (%j) opens nothing",
		async (text) => {
			const phone = await twoAccounts();
			phone.secrets.values.set(accountKeyName(SCOPE), text);
			const answer = await start(phone)
				.accountStore(SCOPE)
				.catch((error: Error) => error.name);
			// Nothing at all is what destroying leaves where a delete is refused.
			expect(answer).toBe(text === "" ? null : "StoreNotReady");
		},
	);

	it("the device's: the phone goes on, is no reinstall, and the accounts are untouched", async () => {
		const phone = await twoAccounts();
		phone.secrets.values.delete(DEVICE_KEY);
		const store = start(phone);
		expect(await store.device.get("app:first-run")).not.toBeNull();
		expect(await store.signedInAs()).toBeNull();
		const mine = await store.accountStore(SCOPE);
		expect(await mine?.durable.keys("")).toEqual([ENTRY]);
	});
});

// An iPhone set up from the backup of another has every file and no keystore item.
describe("a phone restored from a backup", () => {
	async function restored() {
		const phone = await twoAccounts();
		const key = keyItem(phone) ?? "";
		phone.secrets.values.clear();
		return { phone, key, old: accountFile(SCOPE, key, "queue") };
	}
	const aside = () => files().filter((name) => name.startsWith("aside-"));

	it("a sign-in the server took gets new files, and the old ones are set aside whole", async () => {
		const { phone, old } = await restored();
		const store = start(phone);
		const mine = await store.createAccount(SCOPE, true);
		expect(await mine.durable.keys("")).toEqual([]);
		await mine.durable.set("new", "1");
		expect(aside()).toHaveLength(2);
		expect(rowsIn(dir, `aside-${old}`)).toEqual([ENTRY]);
		expect(await store.device.get(asideNote(SCOPE))).not.toBeNull();
		// The next start finds the new files, and leaves the ones aside alone.
		const next = start(phone);
		await next.sweepLeft();
		const again = await next.accountStore(SCOPE);
		expect(await again?.durable.keys("")).toEqual(["new"]);
		expect(rowsIn(dir, `aside-${old}`)).toEqual([ENTRY]);
		// The other account's wait for its own sign-in.
		await expect(next.accountStore(OTHER)).rejects.toThrow(StoreNotReady);
	});

	it("nothing changes without a sign-in the server took", async () => {
		const { phone } = await restored();
		const store = start(phone);
		await expect(store.accountStore(SCOPE)).rejects.toThrow(StoreNotReady);
		await expect(store.createAccount(SCOPE)).rejects.toThrow(StoreNotReady);
		await store.sweepLeft();
		expect(aside()).toEqual([]);
		expect(accountFiles()).toHaveLength(4);
		expect(keyItem(phone)).toBeUndefined();
	});

	it("a keystore that cannot be read, or whose nothing may mean unreadable, sets nothing aside", async () => {
		const { phone } = await restored();
		const android = startStore(phone, lost, false, false);
		await expect(android.createAccount(SCOPE, true)).rejects.toThrow(
			StoreNotReady,
		);
		const store = start(phone);
		await store.signedInAs();
		phone.secrets.failing.get = true;
		await expect(store.createAccount(SCOPE, true)).rejects.toThrow(
			StoreNotReady,
		);
		phone.secrets.failing.get = false;
		phone.secrets.values.set(accountKeyName(SCOPE), "not a key");
		await expect(store.createAccount(SCOPE, true)).rejects.toThrow(
			StoreNotReady,
		);
		expect(aside()).toEqual([]);
		expect(accountFiles()).toHaveLength(4);
	});

	/** Both accounts signed in again after the restore, each with its files set aside. */
	async function bothAside() {
		const { phone } = await restored();
		const store = start(phone);
		await store.createAccount(SCOPE, true);
		const mine = aside();
		await store.createAccount(OTHER, true);
		const theirs = aside().filter((name) => !mine.includes(name));
		expect([mine.length, theirs.length]).toEqual([2, 2]);
		return { phone, store, mine };
	}

	it("an account that leaves takes its own set-aside files and no other's", async () => {
		const { store, mine } = await bothAside();
		await store.destroyAccount(OTHER);
		expect(aside()).toEqual(mine);
	});

	it("the next start deletes set-aside files of an account that left, and keeps the rest", async () => {
		const { phone, mine } = await bothAside();
		phone.secrets.values.set(accountKeyName(OTHER), LEFT);
		await start(phone).sweepLeft();
		expect(aside()).toEqual(mine);
	});

	it("an account whose key is there is opened as ever", async () => {
		const phone = await twoAccounts();
		const store = start(phone);
		const mine = await store.createAccount(SCOPE, true);
		expect(await mine.durable.keys("")).toEqual([ENTRY]);
		expect(aside()).toEqual([]);
		expect(await store.device.get(asideNote(SCOPE))).toBeNull();
	});

	it("whichever step the app dies at, the old rows are in one place, and the next sign-in works", async () => {
		for (let at = 1; ; at++) {
			removeDir(dir);
			dir = tempDir();
			const { phone, old } = await restored();
			await start(phone).device.set("x", "1");
			const { dead, count, end } = dying(phone, at);
			const done = await start(dead)
				.createAccount(SCOPE, true)
				.then(
					() => true,
					() => false,
				);
			end();
			const store = start(phone);
			const mine = await store.createAccount(SCOPE, true);
			expect(await mine.durable.keys("")).toEqual([]);
			await store.sweepLeft();
			expect(rowsIn(dir, `aside-${old}`)).toEqual([ENTRY]);
			expect(aside()).toHaveLength(2);
			expect(await store.device.get(asideNote(SCOPE))).not.toBeNull();
			if (done && count.steps < at) break;
		}
	});

	it("files of an account the person took off are not set aside, nor is anything said of them", async () => {
		const phone = await twoAccounts();
		const { deleteFile } = phone.deps;
		// The keystore only deletes, and the files stay: a note says why the key is gone.
		phone.secrets.failing.set = true;
		phone.deps.deleteFile = () => false;
		await start(phone).destroyAccount(SCOPE);
		phone.secrets.failing.set = false;
		phone.deps.deleteFile = deleteFile;
		const store = start(phone);
		const mine = await store.createAccount(SCOPE, true);
		expect(await mine.durable.keys("")).toEqual([]);
		expect(aside()).toEqual([]);
		expect(await store.device.get(asideNote(SCOPE))).toBeNull();
	});

	it("an old key that reads again after its files were set aside mixes nothing", async () => {
		const { phone, key, old } = await restored();
		// The app dies before the new key is made.
		const cut = start(phone);
		await cut.signedInAs();
		phone.secrets.failing.set = true;
		await expect(cut.createAccount(SCOPE, true)).rejects.toThrow();
		phone.secrets.failing.set = false;
		phone.secrets.values.set(accountKeyName(SCOPE), key);
		const store = start(phone);
		expect(await store.accountStore(SCOPE)).toBeNull();
		const mine = await store.createAccount(SCOPE, true);
		expect(await mine.durable.keys("")).toEqual([]);
		expect(keyItem(phone)).not.toBe(key);
		await store.sweepLeft();
		expect(rowsIn(dir, `aside-${old}`)).toEqual([ENTRY]);
	});
});

describe("damage", () => {
	it("a damaged durable value rejects alone, is reported once, and calls that arrive meanwhile all succeed", async () => {
		const phone = newPhone();
		const store = await queueOf(phone);
		for (const n of ["1", "2", "3"]) await store.set(n, n);
		phone.damage(fileOf(phone, SCOPE), "2");
		// At once, so the healthy ones arrive while the connection is replaced.
		const all = await Promise.allSettled([
			store.get("2"),
			store.get("1"),
			store.set("4", "4"),
			store.get("3"),
			store.set("1", "one"),
			store.set("2", "over the damage"),
			store.get("1"),
		]);
		expect(all).toEqual([
			{ status: "rejected", reason: expect.any(ValueDamaged) },
			{ status: "fulfilled", value: "1" },
			{ status: "fulfilled", value: undefined },
			{ status: "fulfilled", value: "3" },
			{ status: "fulfilled", value: undefined },
			{ status: "rejected", reason: expect.any(ValueDamaged) },
			{ status: "fulfilled", value: "one" },
		]);
		expect(await store.keys("")).toEqual(["1", "2", "3", "4"]);
		expect(lost.mock.calls).toEqual([["value"]]);
	});

	it("a long value that comes back without its end, and no error, is damaged too", async () => {
		const phone = newPhone();
		const store = await queueOf(phone);
		await store.set("1", "long".repeat(3000));
		phone.damage(fileOf(phone, SCOPE), "1", "cut");
		await expect(store.get("1")).rejects.toThrow(ValueDamaged);
	});

	it.each(["row", "file"])(
		"a damaged cache %s starts it over empty; the queue and the choices on screen go on",
		async (what) => {
			const phone = await twoAccounts();
			const cache = fileOf(phone, SCOPE, "cache");
			if (what === "row") phone.damage(cache, `cache:${SCOPE}:home`);
			else phone.files.set(cache, "someone else's key");
			const store = start(phone);
			const mine = await store.accountStore(SCOPE);
			expect(await mine?.cache.get(`cache:${SCOPE}:home`)).toBeNull();
			const choices = createScreenChoices();
			await choices.show(mine);
			choices.set("people.segment", "projects");
			expect(await mine?.cache.get("ui.people.segment")).toBe("projects");
			expect(await mine?.durable.keys("")).toEqual([ENTRY]);
			await othersStand(phone);
			expect(lost).not.toHaveBeenCalled();
		},
	);

	it("a queue file its key does not open is not opened and not deleted", async () => {
		const phone = await twoAccounts();
		const file = fileOf(phone, SCOPE);
		phone.files.set(file, "someone else's key");
		const store = start(phone);
		await expect(store.accountStore(SCOPE)).rejects.toThrow(StoreNotReady);
		await expect(store.createAccount(SCOPE)).rejects.toThrow(StoreNotReady);
		phone.files.set(file, keyItem(phone) ?? "");
		const mine = await store.accountStore(SCOPE);
		expect(await mine?.durable.keys("")).toEqual([ENTRY]);
	});

	it.each([
		["a row of it", (phone: Phone) => phone.damage(DEVICE_FILE, "session")],
		[
			"the file",
			(phone: Phone) => phone.files.set(DEVICE_FILE, "someone else's key"),
		],
	])(
		"the device file starts over when %s is damaged: no reinstall, no account touched",
		async (_what, damage) => {
			const phone = await twoAccounts();
			await start(phone).device.set("app:first-run", "2026-10-01");
			damage(phone);
			const store = start(phone);
			expect(await store.signedInAs()).toBeNull();
			expect(await store.device.get("app:first-run")).toBe("remade");
			await store.setSignedIn(WHO);
			expect(await start(phone).signedInAs()).toEqual(WHO);
			const mine = await start(phone).accountStore(SCOPE);
			expect(await mine?.durable.keys("")).toEqual([ENTRY]);
		},
	);

	it.each([
		["locked", 5],
		["an I/O error", 10],
	])(
		"a file that is %s for a moment is not damaged: nothing is deleted, and it answers again",
		async (_what, errcode) => {
			const phone = await twoAccounts();
			await start(phone).device.set("left:https://s|u9", "tag");
			let busy = false;
			const { openFile } = phone.deps;
			phone.deps.openFile = (name) => {
				const driver = openFile(name);
				const wait = () => {
					if (busy) throw Object.assign(new Error("not now"), { errcode });
				};
				return {
					...driver,
					all: (sql, params) => {
						wait();
						return driver.all(sql, params);
					},
					allAsync: async (sql, params) => {
						wait();
						return driver.allAsync(sql, params);
					},
				};
			};
			const store = start(phone);
			const mine = await store.accountStore(SCOPE);
			const before = files();
			busy = true;
			for (const read of [
				() => store.signedInAs(),
				() => mine?.cache.keys(""),
				() => mine?.durable.keys(""),
			])
				await expect(read()).rejects.toThrow(StoreNotReady);
			busy = false;
			expect(files()).toEqual(before);
			expect(await store.signedInAs()).toEqual(WHO);
			expect(await store.device.get("left:https://s|u9")).toBe("tag");
			expect(await mine?.cache.keys("")).toEqual([`cache:${SCOPE}:home`]);
			expect(await mine?.durable.keys("")).toEqual([ENTRY]);
			expect(lost).not.toHaveBeenCalled();
		},
	);

	it.each([
		["the disk does not answer that either", null],
		["every page is whole", "ok"],
	])(
		"rows that cannot be read twice in a row are no damage when %s: nothing starts over",
		async (_why, verdict) => {
			const phone = await twoAccounts();
			let failing = false;
			const { openFile } = phone.deps;
			const failed = () => Object.assign(new Error("not now"), { errcode: 10 });
			phone.deps.openFile = (name) => {
				const driver = openFile(name);
				let dead = false;
				return {
					...driver,
					all: <T extends object>(sql: string, params?: SqlValue[]) => {
						if (dead) throw failed();
						if (failing && sql === "PRAGMA quick_check") {
							if (verdict === null) throw failed();
							return [{ quick_check: verdict }] as T[];
						}
						return driver.all<T>(sql, params);
					},
					allAsync: async <T extends object>(
						sql: string,
						params?: SqlValue[],
					) => {
						if (failing) dead = true;
						if (dead) throw failed();
						return driver.allAsync<T>(sql, params);
					},
				} as SqlDriver;
			};
			const store = start(phone);
			const mine = await store.accountStore(SCOPE);
			failing = true;
			await expect(store.signedInAs()).rejects.toThrow(StoreNotReady);
			await expect(mine?.cache.keys("")).rejects.toThrow(StoreNotReady);
			await expect(mine?.durable.keys("")).rejects.toThrow(StoreNotReady);
			failing = false;
			expect(await store.signedInAs()).toEqual(WHO);
			expect(await mine?.cache.keys("")).toEqual([`cache:${SCOPE}:home`]);
			expect(lost).not.toHaveBeenCalled();
		},
	);

	it("a lock file that is missing is made again, and the accounts open", async () => {
		const phone = await twoAccounts();
		phone.deps.deleteFile(LOCK_FILE);
		await othersStand(phone);
		expect(files()).toContain(LOCK_FILE);
	});

	it("garbage in the lock file does not shut the phone", async () => {
		const phone = newPhone();
		writeFileSync(join(dir, LOCK_FILE), "not a database ".repeat(400));
		await start(phone).device.set("a", "1");
		expect(await start(phone).device.get("a")).toBe("1");
	});

	it("a write the disk refuses rejects, and is not kept in memory as if it were saved", async () => {
		const phone = newPhone();
		await (await queueOf(phone)).set("1", "old");
		const store = await queueOf(
			patched(phone, fileOf(phone, SCOPE), () => ({
				runAsync: async () => {
					throw full();
				},
			})),
		);
		await expect(store.set("1", "new")).rejects.toThrow("full");
		await expect(store.set("2", "new")).rejects.toThrow("full");
		expect(await store.get("1")).toBe("old");
		expect(await store.keys("")).toEqual(["1"]);
	});
});

describe("leaving", () => {
	/** Nothing of the account can be read, and a sign-in works at once and stays. */
	async function gone(phone: Phone, key: string) {
		expect([...phone.secrets.values.values()]).not.toContain(key);
		const store = start(phone);
		expect(await store.accountStore(SCOPE)).toBeNull();
		const mine = await store.createAccount(SCOPE);
		expect(await mine.durable.keys("")).toEqual([]);
		expect(await mine.cache.keys("")).toEqual([]);
		await mine.durable.set("new", "1");
		// The next start sweeps the old files, and not the new ones.
		const next = start(phone);
		expect(await next.leftAccounts()).toEqual([]);
		await next.sweepLeft();
		expect(await (await next.accountStore(SCOPE))?.durable.keys("")).toEqual([
			"new",
		]);
		expect(accountFiles()).toHaveLength(4);
		await othersStand(phone);
	}

	it.each<[string, (phone: Phone) => void]>([
		["is whole", () => undefined],
		["has a damaged row", (p) => p.damage(fileOf(p, SCOPE), ENTRY, "stuck")],
		[
			"does not open",
			(p) => p.files.set(fileOf(p, SCOPE), "someone else's key"),
		],
	])(
		"destroys the key and the files of a store that %s",
		async (_state, spoil) => {
			const phone = await twoAccounts();
			const key = keyItem(phone) ?? "";
			spoil(phone);
			await start(phone).destroyAccount(SCOPE);
			expect(keyItem(phone)).toBe(LEFT);
			expect(accountFiles()).toHaveLength(2);
			await gone(phone, key);
		},
	);

	it("with files that cannot be deleted: they are out of reach, in no one's way, and gone at the next start", async () => {
		const phone = await twoAccounts();
		const key = keyItem(phone) ?? "";
		const { deleteFile } = phone.deps;
		phone.deps.deleteFile = () => false;
		await start(phone).destroyAccount(SCOPE);
		expect(accountFiles()).toHaveLength(4);
		const during = await start(phone).createAccount(SCOPE);
		expect(await during.durable.keys("")).toEqual([]);
		expect([...phone.secrets.values.values()]).not.toContain(key);
		phone.deps.deleteFile = deleteFile;
		await start(phone).sweepLeft();
		expect(accountFiles()).toHaveLength(4);
		expect(accountFiles()).toContain(fileOf(phone, SCOPE));
		await othersStand(phone);
	});

	it("a folder that cannot be listed does not keep the key", async () => {
		const phone = await twoAccounts();
		const key = keyItem(phone) ?? "";
		const { listFiles } = phone.deps;
		let blind = false;
		const later = start(
			changed(phone, {
				listFiles: () => {
					if (blind) throw new Error("no folder");
					return listFiles();
				},
			}),
		);
		await later.accountStore(SCOPE);
		blind = true;
		// Nor can anyone say whether the old file is there: that is not "done".
		await expect(later.destroyAccount(SCOPE)).rejects.toThrow("no folder");
		expect(keyItem(phone)).toBe(LEFT);
		blind = false;
		await start(phone).sweepLeft();
		await gone(phone, key);
	});

	it("whichever step the app dies at, the account is whole or gone, and the next start can go on", async () => {
		let steps = 0;
		for (let at = 1; ; at += 1) {
			removeDir(dir);
			dir = tempDir();
			const phone = await twoAccounts();
			const key = keyItem(phone) ?? "";
			const { dead, count, end } = dying(phone, at);
			await start(dead)
				.destroyAccount(SCOPE)
				.catch(() => undefined);
			end();
			steps = count.steps;
			if (keyItem(phone) === key) {
				const mine = await start(phone).accountStore(SCOPE);
				expect(await mine?.durable.keys("")).toEqual([ENTRY]);
			} else {
				expect(await start(phone).leftAccounts()).toEqual([SCOPE]);
				await start(phone).setSignedIn(null);
				await gone(phone, key);
			}
			if (steps < at) break;
		}
		expect(steps).toBeGreaterThan(8);
	});

	it("a full disk that also stops the keystore: the files go first, and then there is room", async () => {
		const phone = await twoAccounts();
		const key = keyItem(phone) ?? "";
		const { set } = phone.secrets;
		phone.secrets.set = async (name, value) => {
			if (accountFiles().length > 2) throw new Error("no room");
			await set(name, value);
		};
		await start(phone).destroyAccount(SCOPE);
		expect(keyItem(phone)).toBe(LEFT);
		await gone(phone, key);
	});

	it("a keystore that takes no write but deletes: the key goes, and a note says why it is gone", async () => {
		const phone = await twoAccounts();
		const key = keyItem(phone) ?? "";
		const { deleteFile } = phone.deps;
		phone.secrets.failing.set = true;
		phone.deps.deleteFile = () => false;
		await start(phone).destroyAccount(SCOPE);
		expect(keyItem(phone)).toBeUndefined();
		// Files and no key, but nobody has to be asked again.
		const store = start(phone);
		expect(await store.accountStore(SCOPE)).toBeNull();
		expect(await store.leftAccounts()).toEqual([SCOPE]);
		phone.secrets.failing.set = false;
		phone.deps.deleteFile = deleteFile;
		await store.destroyAccount(SCOPE);
		await gone(phone, key);
	});

	/** The keystore refuses everything, and the files cannot be deleted either. */
	async function refused() {
		const phone = await twoAccounts();
		const { deleteFile } = phone.deps;
		phone.deps.deleteFile = () => false;
		phone.secrets.failing.set = true;
		phone.secrets.failing.delete = true;
		await expect(start(phone).destroyAccount(SCOPE)).rejects.toThrow();
		phone.secrets.failing.set = false;
		phone.secrets.failing.delete = false;
		phone.deps.deleteFile = deleteFile;
		return phone;
	}

	it("a keystore that says it wrote and did not: the key goes all the same", async () => {
		const phone = await twoAccounts();
		const { set } = phone.deps.secrets;
		phone.deps.secrets.set = async (name, value) => {
			if (name !== accountKeyName(SCOPE)) await set(name, value);
		};
		const key = keyItem(phone);
		expect(key).toBeTruthy();
		await start(phone).destroyAccount(SCOPE);
		expect(keyItem(phone)).not.toBe(key);
		expect(keyItem(phone, OTHER)).toBeTruthy();
	});

	it("a keystore that refuses everything: it rejects, the account stays shut, and a later try ends it", async () => {
		const phone = await refused();
		const key = keyItem(phone) ?? "";
		expect(key).toMatch(/^[0-9a-f]{64}$/);
		const store = start(phone);
		expect(await store.accountStore(SCOPE)).toBeNull();
		expect(await store.leftAccounts()).toEqual([SCOPE]);
		await store.destroyAccount(SCOPE);
		await gone(phone, key);
	});

	it("its note never touches what a new sign-in wrote, nor does it bring the old changes back", async () => {
		const phone = await refused();
		const mine = await start(phone).createAccount(SCOPE);
		expect(await mine.durable.keys("")).toEqual([]);
		await mine.durable.set("new", "1");
		const next = start(phone);
		expect(await next.leftAccounts()).toEqual([]);
		await next.sweepLeft();
		expect(await (await next.accountStore(SCOPE))?.durable.keys("")).toEqual([
			"new",
		]);
		await othersStand(phone);
	});

	it("a store that someone still holds is dead: it writes nothing, and makes no key or file again", async () => {
		const phone = await twoAccounts();
		const store = start(phone);
		const mine = await store.accountStore(SCOPE);
		// The Android background task, in a JS context of its own.
		const task = start(phone);
		const theirs = await task.accountStore(SCOPE);
		await store.destroyAccount(SCOPE);
		await expect(mine?.durable.set("late", "1")).rejects.toThrow(AccountGone);
		await expect(mine?.cache.get("x")).rejects.toThrow(AccountGone);
		// What it had open was deleted under it; its next piece of work finds nothing.
		await theirs?.durable.set("late", "1").catch(() => undefined);
		expect(await task.accountStore(SCOPE)).toBeNull();
		expect(await task.signedInAccount()).toBeNull();
		expect(accountFiles()).toHaveLength(2);
		expect(keyItem(phone)).toBe(LEFT);
		// The person signs in again: the task gets the new store, not what it held.
		await store.createAccount(SCOPE);
		const fresh = await task.accountStore(SCOPE);
		expect(await fresh?.durable.keys("")).toEqual([]);
	});

	it("a context that slept through a sign-out and a new sign-in works on the new files, never on the ones it still has open", async () => {
		const phone = await twoAccounts();
		const task = start(phone);
		const old = await task.accountStore(SCOPE);
		const app = start(phone);
		await app.destroyAccount(SCOPE);
		await app.createAccount(SCOPE);
		const fresh = await task.accountStore(SCOPE);
		expect(await fresh?.durable.keys("")).toEqual([]);
		await expect(old?.durable.get(ENTRY)).rejects.toThrow(AccountGone);
	});

	it("a dead connection does not open the file again once the account has left", async () => {
		const phone = await twoAccounts();
		const task = start(phone);
		const theirs = await task.accountStore(SCOPE);
		phone.damage(fileOf(phone, SCOPE), ENTRY);
		const before = files().length;
		phone.secrets.values.set(accountKeyName(SCOPE), LEFT);
		await expect(theirs?.durable.get(ENTRY)).rejects.toThrow(AccountGone);
		expect(files()).toHaveLength(before);
	});
});

describe("moving from the files of earlier builds", () => {
	const THIRD = "http://10.0.0.2:2997|u3";
	/** One signed-in account and two that left unsent changes behind. */
	const OLD: Record<string, string> = {
		"app:first-run": "2026-10-01",
		"retrospend.errorLog": "[]",
		"cache:https://s:me": JSON.stringify({ schema: 1, data: { id: "u1" } }),
		[`cache:${SCOPE}:home`]: "Secret lunch ".repeat(400),
		[ENTRY]: "Secret taxi",
		[`outboxSeq:${SCOPE}`]: "1",
		[`push.registration.${SCOPE}`]: "{}",
		"push.enabled": JSON.stringify(WHO),
		"ui.search.recent": '["rent"]',
		[THEIRS]: "Secret bus",
		[`discarded:outbox:${OTHER}:0000000002:x`]: "1",
		[`outbox:${THIRD}:0000000001:c`]: "Secret \u{1F35D}",
		[`undoGen:${THIRD}:c`]: "2",
	};
	const oldFiles = () => files().filter((f) => f.startsWith(PLAIN_FILE));

	/** Every row is with its account, under its own key, and the old files are gone. */
	async function moved(phone: Phone) {
		const store = start(phone);
		const [mine, theirs, third] = await Promise.all(
			[SCOPE, OTHER, THIRD].map((scope) => store.accountStore(scope)),
		);
		expect(Object.fromEntries((await mine?.durable.entries("")) ?? [])).toEqual(
			{
				[ENTRY]: "Secret taxi",
				[`outboxSeq:${SCOPE}`]: "1",
				[`push.registration.${SCOPE}`]: "{}",
				"push.enabled": JSON.stringify(WHO),
			},
		);
		expect(Object.fromEntries((await mine?.cache.entries("")) ?? [])).toEqual({
			[`cache:${SCOPE}:home`]: OLD[`cache:${SCOPE}:home`],
			[`cache:${SCOPE}:me`]: OLD["cache:https://s:me"],
			"ui.search.recent": '["rent"]',
		});
		expect(await theirs?.durable.entries("")).toEqual([
			[`discarded:outbox:${OTHER}:0000000002:x`, "1"],
			[THEIRS, "Secret bus"],
		]);
		expect(await third?.durable.entries("")).toEqual([
			[`outbox:${THIRD}:0000000001:c`, "Secret \u{1F35D}"],
			[`undoGen:${THIRD}:c`, "2"],
		]);
		expect(await store.signedInAs()).toEqual(WHO);
		expect(await store.device.keys("")).toEqual([
			"app:first-run",
			"retrospend.errorLog",
			"session",
		]);
		expect(
			new Set([SCOPE, OTHER, THIRD].map((s) => keyItem(phone, s))).size,
		).toBe(3);
		expect(oldFiles()).toEqual([]);
	}

	it("each account gets its own rows, also those not signed in", async () => {
		const phone = newPhone();
		seedPlain(dir, OLD);
		await moved(phone);
		await moved(phone);
		expect(lost).not.toHaveBeenCalled();
	});

	it("nothing is lost whichever step the app dies at, and the next start finishes", async () => {
		let steps = 0;
		for (let at = 1; ; at += 1) {
			removeDir(dir);
			dir = tempDir();
			const phone = newPhone();
			seedPlain(dir, OLD);
			const { dead, count, end } = dying(phone, at);
			await start(dead)
				.device.keys("")
				.catch(() => undefined);
			end();
			steps = count.steps;
			await moved(phone);
			// What a killed try left half filled goes too.
			await start(phone).sweepLeft();
			expect(accountFiles()).toHaveLength(6);
			if (steps < at) break;
		}
		expect(lost).not.toHaveBeenCalled();
		// The walk covered the whole move, not only its first steps.
		expect(steps).toBeGreaterThan(50);
	}, 60_000);

	it("a full disk halfway keeps the old file whole, and the move is made once there is room", async () => {
		const phone = newPhone();
		seedPlain(dir, OLD);
		let room = 3;
		const { openFile } = phone.deps;
		phone.deps.openFile = (name) => {
			const driver = openFile(name);
			return {
				...driver,
				runMany: (sql, lists) => {
					if (lists.length > 0 && room-- <= 0) throw full();
					driver.runMany(sql, lists);
				},
			};
		};
		await expect(start(phone).accountStore(SCOPE)).rejects.toThrow(
			StoreNotReady,
		);
		expect(rowsIn(dir, PLAIN_FILE)).toHaveLength(Object.keys(OLD).length);
		room = Number.POSITIVE_INFINITY;
		await moved(phone);
	});

	it("a damaged row is said, and is in the queue as one that cannot be read", async () => {
		const phone = newPhone();
		seedPlain(dir, OLD);
		const damaged = patched(phone, PLAIN_FILE, (driver) => ({
			all: (sql, params) => {
				if (params?.[0] === THEIRS)
					throw Object.assign(new Error("malformed"), { errcode: 11 });
				return driver.all(sql, params);
			},
		}));
		const theirs = await start(damaged).accountStore(OTHER);
		expect(lost.mock.calls).toEqual([["key"]]);
		if (!theirs) throw new Error("The account is not here");
		expect(await createOutbox(theirs.durable, OTHER).all()).toMatchObject([
			{ clientId: "b", lastError: "unreadable" },
		]);
		const mine = await start(phone).accountStore(SCOPE);
		expect(await mine?.durable.get(ENTRY)).toBe("Secret taxi");
	});

	it("an old file that cannot be deleted is emptied, holds nobody up, and is tried again", async () => {
		const phone = newPhone();
		seedPlain(dir, OLD);
		const { deleteFile } = phone.deps;
		phone.deps.deleteFile = (name) => name !== PLAIN_FILE && deleteFile(name);
		const store = start(phone);
		const mine = await store.accountStore(SCOPE);
		expect(readFileSync(join(dir, PLAIN_FILE)).includes("Secret")).toBe(false);
		// What the app deletes does not come back from it.
		await mine?.durable.delete(ENTRY);
		// It holds nothing any more, so leaving is not held up either.
		expect(await store.destroyAccount(SCOPE)).toBe(true);
		phone.deps.deleteFile = deleteFile;
		await start(phone).device.keys("");
		expect(oldFiles()).toEqual([]);
		expect(await start(phone).accountStore(SCOPE)).toBeNull();
		expect(
			await (await start(phone).accountStore(OTHER))?.durable.keys("outbox:"),
		).toEqual([THEIRS]);
	});

	it("an old file that outlived the move and a lost device file does not bring back an account that left", async () => {
		const phone = newPhone();
		seedPlain(dir, OLD);
		// It can be neither emptied nor deleted.
		const stuck = patched(phone, PLAIN_FILE, (driver) => ({
			exec: (sql) => {
				if (sql.startsWith("DELETE")) throw new Error("in use");
				driver.exec(sql);
			},
			runMany: () => {
				throw new Error("in use");
			},
		}));
		const { deleteFile } = phone.deps;
		stuck.deps.deleteFile = (name) => name !== PLAIN_FILE && deleteFile(name);
		const store = start(stuck);
		const theirs = await store.accountStore(OTHER);
		await theirs?.durable.set("newer", "1");
		await store.destroyAccount(SCOPE).catch(() => undefined);
		phone.files.set(DEVICE_FILE, "someone else's key");
		const again = start(phone);
		expect(await again.accountStore(SCOPE)).toBeNull();
		expect(await (await again.accountStore(OTHER))?.durable.get("newer")).toBe(
			"1",
		);
	});

	describe("a sign-out before the move could be made", () => {
		const fullDisk = (phone: Phone) => {
			const { openFile } = phone.deps;
			return changed(phone, {
				openFile: (name) => {
					const driver = openFile(name);
					return {
						...driver,
						runMany: (sql, lists) => {
							if (lists.length > 0 && sql.startsWith("INSERT")) throw full();
							driver.runMany(sql, lists);
						},
					};
				},
			});
		};

		it("takes the rows of whoever was signed in, and nobody else's", async () => {
			const phone = newPhone();
			seedPlain(dir, OLD);
			const store = start(fullDisk(phone));
			await expect(store.signedInAs()).rejects.toThrow(StoreNotReady);
			await store.leaveUnmoved("https://s");
			for (const file of oldFiles())
				expect(readFileSync(join(dir, file)).includes("Secret taxi")).toBe(
					false,
				);
			const next = start(phone);
			expect(await next.accountStore(SCOPE)).toBeNull();
			expect(await next.signedInAs()).toBeNull();
			expect(await (await next.accountStore(OTHER))?.durable.get(THEIRS)).toBe(
				"Secret bus",
			);
		});

		it("takes what a try that was cut off had copied already", async () => {
			const phone = newPhone();
			seedPlain(dir, OLD);
			// The queue arrives, the cache does not.
			const half = changed(phone, {
				openFile: (name) => {
					const driver = phone.deps.openFile(name);
					return {
						...driver,
						runMany: (sql, lists) => {
							if (lists.length > 0 && name.endsWith("-cache.db")) throw full();
							driver.runMany(sql, lists);
						},
					};
				},
			});
			const store = start(half);
			await expect(store.signedInAs()).rejects.toThrow(StoreNotReady);
			expect(rowsIn(dir, fileOf(phone, SCOPE))).toContain(ENTRY);
			await store.leaveUnmoved("https://s");
			expect(keyItem(phone)).toBe(LEFT);
			expect(await start(phone).accountStore(SCOPE)).toBeNull();
		});

		it("rejects when nobody was signed in on that server", async () => {
			const phone = newPhone();
			seedPlain(dir, OLD);
			await expect(
				start(fullDisk(phone)).leaveUnmoved("https://elsewhere"),
			).rejects.toThrow("Whose");
			await moved(phone);
		});

		it("an old file that is no database is kept until the person lets it go", async () => {
			const phone = newPhone();
			writeFileSync(join(dir, PLAIN_FILE), "garbage ".repeat(1000));
			await expect(start(phone).signedInAs()).rejects.toThrow(StoreNotReady);
			expect(oldFiles().length).toBeGreaterThan(0);
			await start(phone).leaveUnmoved("https://s");
			expect(oldFiles()).toEqual([]);
			expect(await start(phone).signedInAs()).toBeNull();
		});
	});

	it("an old file that can be neither emptied nor deleted is taken in once: what was sent or discarded since stays gone", async () => {
		const phone = newPhone();
		seedPlain(dir, OLD);
		const { deleteFile } = phone.deps;
		const stuck = patched(phone, PLAIN_FILE, (driver) => ({
			exec: (sql) => {
				if (sql.startsWith("DELETE")) throw new Error("in use");
				driver.exec(sql);
			},
		}));
		stuck.deps.deleteFile = (name) => name !== PLAIN_FILE && deleteFile(name);
		const mine = await start(stuck).accountStore(SCOPE);
		await mine?.durable.delete(ENTRY);
		const again = await start(stuck).accountStore(SCOPE);
		expect(await again?.durable.keys("outbox:")).toEqual([]);
	});

	describe("an old file that cannot be emptied while one account waits for its key", () => {
		/** Ana and Bo are here, Bo's key reads as nothing, and an old build left a change of each. */
		async function waiting() {
			const phone = await twoAccounts();
			const key = keyItem(phone, OTHER) ?? "";
			phone.secrets.values.delete(accountKeyName(OTHER));
			seedPlain(dir, {
				"app:first-run": "x",
				"cache:https://s:me": JSON.stringify({ schema: 1, data: { id: "u1" } }),
				[`outbox:${SCOPE}:0000000001:anas`]: "1",
				[`outbox:${OTHER}:0000000001:bos`]: "1",
			});
			const { deleteFile } = phone.deps;
			const stuck = patched(phone, PLAIN_FILE, (driver) => ({
				exec: (sql) => {
					if (sql.startsWith("DELETE")) throw new Error("in use");
					driver.exec(sql);
				},
				runMany: () => {
					throw new Error("in use");
				},
			}));
			stuck.deps.deleteFile = (name) => name !== PLAIN_FILE && deleteFile(name);
			const mine = await start(stuck).accountStore(SCOPE);
			const taken = (await mine?.durable.keys("outbox:")) ?? [];
			expect(taken).toHaveLength(2);
			return { phone, stuck, key, mine, taken };
		}

		it("what was discarded or who signed in since is not undone, and the waiting account gets its rows once its key is back", async () => {
			const { phone, stuck, key, mine, taken } = await waiting();
			await mine?.durable.commit(taken.map((k) => [k, null]));
			await start(stuck).setSignedIn({ ...WHO, token: "tag" });
			for (const _start of [1, 2]) {
				const again = await start(stuck).accountStore(SCOPE);
				expect(await again?.durable.keys("outbox:")).toEqual([]);
			}
			expect((await start(stuck).signedInAs())?.token).toBe("tag");
			phone.secrets.values.set(accountKeyName(OTHER), key);
			const theirs = await start(stuck).accountStore(OTHER);
			const keys = (await theirs?.durable.keys("outbox:")) ?? [];
			expect(keys).toEqual([THEIRS, `outbox:${OTHER}:0000000002:bos`]);
			// From here nobody waits: what Bo discards stays gone too.
			await theirs?.durable.commit(keys.map((k) => [k, null]));
			const later = await start(stuck).accountStore(OTHER);
			expect(await later?.durable.keys("outbox:")).toEqual([]);
		});

		it("a waiting account that the person signs out of does not come back", async () => {
			const { stuck } = await waiting();
			await start(stuck)
				.destroyAccount(OTHER)
				.catch(() => undefined);
			expect(await start(stuck).accountStore(OTHER)).toBeNull();
		});

		it("rows that can only partly be deleted all stay, so what was discarded since does not come back", async () => {
			const phone = await twoAccounts();
			phone.secrets.values.delete(accountKeyName(OTHER));
			const damaged = `outbox:${SCOPE}:0000000002:damaged`;
			seedPlain(dir, {
				"app:first-run": "x",
				[`outbox:${SCOPE}:0000000001:first`]: "1",
				[damaged]: "1",
				[`outbox:${OTHER}:0000000001:bos`]: "1",
			});
			const partly = patched(phone, PLAIN_FILE, (driver) => ({
				runMany: (sql, lists) => {
					for (const params of lists) {
						if (params[0] === damaged) throw new Error("a damaged page");
						driver.run(sql, params);
					}
				},
			}));
			const mine = await start(partly).accountStore(SCOPE);
			const keys = (await mine?.durable.keys("outbox:")) ?? [];
			expect(keys).toHaveLength(3);
			await mine?.durable.commit(keys.map((k) => [k, null]));
			const again = await start(partly).accountStore(SCOPE);
			expect(await again?.durable.keys("outbox:")).toEqual([]);
		});

		it("a waiting account that leaves and signs in again in the same run does not get back what it gave up", async () => {
			const { stuck } = await waiting();
			const store = start(stuck);
			// As in the running app, the device file is open by then.
			await store.device.keys("");
			await store.destroyAccount(OTHER).catch(() => undefined);
			await store.createAccount(OTHER);
			const theirs = await start(stuck).accountStore(OTHER);
			expect(await theirs?.durable.keys("")).toEqual([]);
		});

		it("the waiting account's rows go when it leaves, and nobody else's that were taken in come back by that", async () => {
			const { phone, stuck, mine, taken } = await waiting();
			await mine?.durable.commit(taken.map((k) => [k, null]));
			// The file takes changes again by the time Bo leaves.
			const store = start(stuck);
			await store.device.keys("");
			Object.assign(stuck.deps, { openFile: phone.deps.openFile });
			await store.destroyAccount(OTHER);
			const again = await start(phone).accountStore(SCOPE);
			expect(await again?.durable.keys("outbox:")).toEqual([]);
		});

		const MARK = "old:taken";
		it.each<[string, (store: PhoneStore, phone: Phone) => Promise<void>]>([
			["is gone, as the last start left it", async () => undefined],
			[
				"is an older one that could not be taken out",
				async (store) =>
					store.device.set(
						MARK,
						JSON.stringify({ text: "0".repeat(64), waiting: [OTHER] }),
					),
			],
			[
				"is no text the app wrote",
				async (store) => store.device.set(MARK, "{half"),
			],
			[
				"sits on a damaged page",
				async (store, phone) => {
					await store.device.set(MARK, "{}");
					phone.damage(DEVICE_FILE, MARK);
				},
			],
		])(
			"what an old build queued for a second account since stays when the first one leaves, and arrives later: the mark %s",
			async (_mark, spoil) => {
				const { phone, stuck } = await waiting();
				// Cy is here too. An old build queues a change of Cy, and that key reads as nothing as well.
				await start(stuck).createAccount(THIRD);
				const key = keyItem(phone, THIRD) ?? "";
				phone.secrets.values.delete(accountKeyName(THIRD));
				const cys = `outbox:${THIRD}:0000000001:cys`;
				const plain = nodeDriver(join(dir, PLAIN_FILE));
				plain.run("INSERT INTO storage VALUES (?, '1')", [cys]);
				plain.close();
				// By now the file takes changes: only who waits is left in it.
				const bos = `outbox:${OTHER}:0000000001:bos`;
				const mark = await start(phone).device.get(MARK);
				expect(rowsIn(dir, PLAIN_FILE)).toEqual([cys, bos].sort());
				// Found by a start, and there while the app runs, as when taking it out failed.
				await spoil(start(phone), phone);
				const store = start(phone);
				await store.device.keys("");
				await spoil(store, phone);
				await store.destroyAccount(OTHER);
				expect(rowsIn(dir, PLAIN_FILE)).toEqual([cys]);
				phone.secrets.values.set(accountKeyName(THIRD), key);
				const theirs = await start(phone).accountStore(THIRD);
				expect(await theirs?.durable.keys("outbox:")).toEqual([cys]);
				expect(oldFiles()).toEqual([]);
				// Nothing that is out of date is left to be believed.
				expect(mark).toBeNull();
			},
		);
	});

	describe("the old build is used again", () => {
		const PROFILE = {
			"app:first-run": "x",
			"cache:https://s:me": JSON.stringify({ schema: 1, data: { id: "u1" } }),
		};
		const entryOf = (scope: string, seq: number, id: string) =>
			`outbox:${scope}:${String(seq).padStart(10, "0")}:${id}`;
		const ids = async (phone: Phone, scope: string, list = "outbox") => {
			const store = await start(phone).accountStore(scope);
			return (await store?.durable.keys(`${list}:`))?.map((k) =>
				k.slice(k.lastIndexOf(":") + 1),
			);
		};

		it("after a finished move: what was typed there goes behind what waits here, and the file goes", async () => {
			const phone = newPhone();
			seedPlain(dir, { ...PROFILE, [entryOf(SCOPE, 1, "a")]: "1" });
			const mine = await start(phone).accountStore(SCOPE);
			await mine?.durable.commit([
				[entryOf(SCOPE, 2, "b"), "2"],
				[`outboxSeq:${SCOPE}`, "2"],
				[`undoGen:${SCOPE}:z`, "4"],
			]);
			seedPlain(dir, {
				...PROFILE,
				[entryOf(SCOPE, 1, "c")]: "3",
				[entryOf(SCOPE, 2, "d")]: "4",
				[`acked:${SCOPE}:0000000003:e`]: "5",
				[`discarded:${entryOf(SCOPE, 4, "f")}`]: "1",
				[`outboxSeq:${SCOPE}`]: "4",
				[`undoGen:${SCOPE}:z`]: "1",
			});
			expect(await ids(phone, SCOPE)).toEqual(["a", "b", "c", "d"]);
			const store = await start(phone).accountStore(SCOPE);
			expect(await store?.durable.keys("")).toEqual(
				[
					`acked:${SCOPE}:0000000005:e`,
					`discarded:${entryOf(SCOPE, 6, "f")}`,
					entryOf(SCOPE, 1, "a"),
					entryOf(SCOPE, 2, "b"),
					entryOf(SCOPE, 3, "c"),
					entryOf(SCOPE, 4, "d"),
					`outboxSeq:${SCOPE}`,
					`undoGen:${SCOPE}:z`,
				].sort(),
			);
			expect(await store?.durable.get(`outboxSeq:${SCOPE}`)).toBe("6");
			expect(await store?.durable.get(`undoGen:${SCOPE}:z`)).toBe("4");
			expect(oldFiles()).toEqual([]);
		});

		it("after a move that was cut off: the old file is right about what it sent and what it typed", async () => {
			const phone = newPhone();
			seedPlain(dir, {
				...PROFILE,
				[entryOf(SCOPE, 1, "sent-there")]: "1",
				[THEIRS]: "1",
			});
			let room = false;
			const { openFile } = phone.deps;
			phone.deps.openFile = (name) => {
				const driver = openFile(name);
				return {
					...driver,
					runMany: (sql, lists) => {
						if (!room && name === DEVICE_FILE && lists.length > 0) throw full();
						driver.runMany(sql, lists);
					},
				};
			};
			await expect(start(phone).signedInAs()).rejects.toThrow(StoreNotReady);
			const plain = nodeDriver(join(dir, PLAIN_FILE));
			plain.exec("DELETE FROM storage WHERE key LIKE '%sent-there'");
			plain.run("INSERT INTO storage VALUES (?, ?)", [
				entryOf(SCOPE, 2, "typed-there"),
				"2",
			]);
			plain.close();
			room = true;
			expect(await ids(phone, SCOPE)).toEqual(["typed-there"]);
			expect(await ids(phone, OTHER)).toEqual(["b"]);
		});

		it("an entry both have is there once: sent on the old build it is not sent again, and a readable one is not written over by a damaged one", async () => {
			const phone = newPhone();
			const mine = await start(phone).createAccount(SCOPE);
			await mine.durable.commit([
				[entryOf(SCOPE, 1, "both"), "ours"],
				[entryOf(SCOPE, 2, "sent-there"), "ours"],
				[`acked:${SCOPE}:0000000003:sent-here`, "ours"],
				[entryOf(SCOPE, 4, "damaged-there"), "ours"],
			]);
			seedPlain(dir, {
				...PROFILE,
				[entryOf(SCOPE, 1, "both")]: "theirs",
				[`acked:${SCOPE}:0000000002:sent-there`]: "theirs",
				[entryOf(SCOPE, 3, "sent-here")]: "theirs",
				// As a row that cannot be read arrives.
				[entryOf(SCOPE, 4, "damaged-there")]: "",
			});
			const store = await start(phone).accountStore(SCOPE);
			expect(await ids(phone, SCOPE)).toEqual(["both", "damaged-there"]);
			expect(await store?.durable.get(entryOf(SCOPE, 4, "damaged-there"))).toBe(
				"ours",
			);
			expect(await store?.durable.get(entryOf(SCOPE, 1, "both"))).toBe(
				"theirs",
			);
			expect((await ids(phone, SCOPE, "acked"))?.sort()).toEqual([
				"sent-here",
				"sent-there",
			]);
		});

		it("signed out there: nobody is signed in here", async () => {
			const phone = await twoAccounts();
			seedPlain(dir, { "app:first-run": "x", [THEIRS]: "2" });
			expect(await start(phone).signedInAs()).toBeNull();
			const mine = await start(phone).accountStore(SCOPE);
			expect(await mine?.durable.keys("")).toEqual([ENTRY]);
		});

		it("an account whose key reads as nothing: its rows wait in the old file, the others are taken in, and nothing is made", async () => {
			const phone = await twoAccounts();
			const key = keyItem(phone) ?? "";
			phone.secrets.values.delete(accountKeyName(SCOPE));
			seedPlain(dir, {
				...PROFILE,
				[entryOf(SCOPE, 1, "new")]: "1",
				[entryOf(OTHER, 1, "new")]: "1",
			});
			expect(await ids(phone, OTHER)).toEqual(["b", "new"]);
			expect(rowsIn(dir, PLAIN_FILE)).toEqual([
				"cache:https://s:me",
				entryOf(SCOPE, 1, "new"),
			]);
			expect(keyItem(phone)).toBeUndefined();
			expect(await start(phone).signedInAs()).toMatchObject(WHO);
			phone.secrets.values.set(accountKeyName(SCOPE), key);
			expect(await ids(phone, SCOPE)).toEqual(["a", "new"]);
			expect(await start(phone).signedInAs()).toMatchObject(WHO);
			expect(oldFiles()).toEqual([]);
		});

		it("the person lets that account go: its rows go from the old file too", async () => {
			const phone = await twoAccounts();
			phone.secrets.values.delete(accountKeyName(SCOPE));
			seedPlain(dir, { ...PROFILE, [entryOf(SCOPE, 1, "new")]: "1" });
			const store = start(phone);
			await expect(store.accountStore(SCOPE)).rejects.toThrow(StoreNotReady);
			await store.destroyAccount(SCOPE);
			expect(oldFiles()).toEqual([]);
			expect(await start(phone).accountStore(SCOPE)).toBeNull();
			await othersStand(phone);
		});
	});

	it("an old file with nothing taken in before is not hashed: a long one takes seconds", async () => {
		const phone = newPhone();
		seedPlain(dir, OLD);
		const hash = jest.mocked(sha256Hex).mockClear();
		await start(phone).accountStore(SCOPE);
		expect(
			hash.mock.calls.filter(([text]) => text.includes("outbox:")),
		).toEqual([]);
	});

	it("overwrites the plain rows with nothing of them going to a journal", async () => {
		const phone = newPhone();
		seedPlain(dir, OLD);
		let journal: boolean | null = null;
		const watched = patched(phone, PLAIN_FILE, (driver) => {
			// Node's SQLite overwrites deleted rows unasked; a phone's may not.
			driver.exec("PRAGMA secure_delete = OFF");
			return {
				exec: (sql) => {
					if (!sql.startsWith("DELETE")) return driver.exec(sql);
					driver.exec("BEGIN");
					driver.exec(sql);
					journal = files().includes(`${PLAIN_FILE}-journal`);
					driver.exec("COMMIT");
				},
			};
		});
		watched.deps.deleteFile = (name) =>
			name !== PLAIN_FILE && phone.deps.deleteFile(name);
		await start(watched).device.keys("");
		expect(journal).toBe(false);
		expect(readFileSync(join(dir, PLAIN_FILE)).includes("Secret")).toBe(false);
	});
});

describe("a build with no cipher", () => {
	it("refuses in a release: no account is made, and the plain file stays for a build that has one", async () => {
		const phone = cipherFake(dir, { cipher: false });
		seedPlain(dir, { [ENTRY]: "kept" });
		await expect(start(phone).createAccount(SCOPE)).rejects.toThrow(
			StoreNotReady,
		);
		expect(rowsIn(dir, PLAIN_FILE)).toEqual([ENTRY]);
	});

	it("goes on in plain files in development, across starts, and leaving works", async () => {
		const phone = cipherFake(dir, { cipher: false });
		const store = start(phone, true);
		await (await store.createAccount(SCOPE)).durable.set("a", "1");
		const next = start(phone, true);
		expect(await (await next.accountStore(SCOPE))?.durable.get("a")).toBe("1");
		await next.destroyAccount(SCOPE);
		expect(accountFiles()).toEqual([]);
	});
});

it("the choices screens read are the signed-in person's: none before they are shown, none after they go", async () => {
	const phone = await twoAccounts();
	const store = start(phone);
	const choices = createScreenChoices();
	expect(() => choices.get("search.recent")).toThrow(StoreNotReady);
	const mine = await store.accountStore(SCOPE);
	await choices.show(mine);
	expect(choices.get("search.recent")).toBeNull();
	choices.set("search.recent", "1");
	choices.set("settle.method", "cash");
	expect(await mine?.cache.keys("ui.")).toHaveLength(2);
	await choices.clear();
	expect(() => choices.get("search.recent")).toThrow(StoreNotReady);
	expect(await mine?.cache.keys("ui.")).toEqual([]);
});

it("the app's own store reports a loss in the error log", async () => {
	const phone = newPhone();
	await (await queueOf(phone)).set(ENTRY, "{}");
	phone.damage(fileOf(phone, SCOPE), ENTRY);
	jest.resetModules();
	jest.doMock("./engine-db/app-deps", () => ({
		appOpenDeps: () => phone.deps,
	}));
	jest.doMock("./engine-db/expo-driver", () => ({
		listExpoFiles: phone.deps.listFiles,
	}));
	try {
		const { accountStore } =
			require("./sqlite-store") as typeof import("./sqlite-store");
		const mine = await accountStore(SCOPE);
		await mine?.durable.get(ENTRY).catch(() => undefined);
		const { getErrorLog } =
			require("@/features/feedback/runtime") as typeof import("@/features/feedback/runtime");
		expect(await getErrorLog().recent()).toMatchObject([
			{ message: "Error: A value saved on this phone can not be read" },
		]);
	} finally {
		jest.dontMock("./engine-db/app-deps");
		jest.dontMock("./engine-db/expo-driver");
	}
});

// The outbox is the only copy of a write the server does not have yet.
describe("the outbox over a damaged file", () => {
	const entry = (clientId: string, more = {}) => ({
		clientId,
		entity: "expenses",
		kind: "create" as const,
		targetId: clientId,
		baseVersion: null,
		payload: { title: clientId },
		...more,
	});
	/** An outbox whose first entry and sequence sit on damaged pages, with two entries that wait for it. */
	async function damagedOutbox() {
		const phone = newPhone();
		const before = createOutbox(await queueOf(phone), SCOPE);
		await before.enqueue(entry("bad"));
		await before.enqueue(
			entry("edit", {
				kind: "update",
				targetId: "row",
				baseVersion: { after: "bad" },
			}),
		);
		await before.enqueue(entry("filed", { chainOn: ["bad"] }));
		await before.enqueue(entry("free"));
		phone.damage(fileOf(phone, SCOPE), `outbox:${SCOPE}:0000000001:bad`);
		phone.damage(fileOf(phone, SCOPE), `outboxSeq:${SCOPE}`);
		return { phone, outbox: createOutbox(await queueOf(phone), SCOPE) };
	}
	const states = async (outbox: ReturnType<typeof createOutbox>) =>
		(await outbox.all()).map((e) => [e.clientId, e.state, e.lastError]);

	it("the outbox lists a damaged entry, holds what chains on it, and sends and queues the rest in order", async () => {
		const { outbox } = await damagedOutbox();
		const listed = [
			["bad", "conflict", "unreadable"],
			["edit", "pending", null],
			["filed", "pending", null],
			["free", "pending", null],
		];
		expect(await states(outbox)).toEqual(listed);
		expect((await outbox.pending()).map((e) => e.clientId)).toContain("bad");
		// Nothing writes over what may be read again some day.
		await outbox.requeue("bad");
		expect(await states(outbox)).toEqual(listed);
		// The damaged count is found again: new entries go last.
		await outbox.enqueue(entry("new"));
		await outbox.enqueue(entry("newer"));
		const sent: string[] = [];
		// Through the composers' view of it, which leaves out what it cannot send.
		await flushOutbox(entryOutbox(outbox), async (e) => {
			sent.push(e.clientId);
			return { status: "sent", version: "v" };
		});
		expect(sent).toEqual(["free", "new", "newer"]);
		// Held as they are: not parked, not sent, and the damaged one still there.
		expect(await states(outbox)).toEqual(listed.slice(0, 3));
	});

	it("discarding a damaged entry takes it off the list for good, and parks what waited for it", async () => {
		const { phone, outbox } = await damagedOutbox();
		await outbox.discard("bad");
		const left = [
			["edit", "conflict", "chain_lost"],
			["filed", "conflict", "chain_lost"],
			["free", "pending", null],
		];
		expect(await states(outbox)).toEqual(left);
		const next = createOutbox(await queueOf(phone), SCOPE);
		expect(await states(next)).toEqual(left);
	});

	// One acked entry that reads but cannot be deleted used to reject every
	// snapshot, flush and Undo after it.
	it("an acked entry that cannot be deleted leaves the list all the same", async () => {
		const phone = newPhone();
		const names = ["undone", "pulled", "old", "older"];
		const device = { bookedAt: 1, changes: [], changed: [] };
		const first = createOutbox(await queueOf(phone), SCOPE);
		for (const id of names) {
			await first.enqueue(entry(id, { device }));
			await first.markSent(id, { version: "v" });
		}
		names.forEach((id, i) => {
			phone.damage(
				fileOf(phone, SCOPE),
				`acked:${SCOPE}:${String(i + 1).padStart(10, "0")}:${id}`,
				"stuck",
			);
		});
		const store = await queueOf(phone);
		let now = NOW;
		const outbox = createOutbox(store, SCOPE, () => now);
		const acked = async () => (await outbox.acked()).map((e) => e.clientId);
		expect(await acked()).toEqual(names);
		await outbox.undone("undone");
		await outbox.retire(["pulled"]);
		expect(await acked()).toEqual(["old", "older"]);
		now = new Date(NOW.getTime() + 8 * 24 * 60 * 60 * 1000);
		expect((await outbox.snapshot()).acked).toEqual([]);
		// A later write still goes, in this run and after a restart.
		await outbox.enqueue(entry("next"));
		const report = await flushOutbox(outbox, async () => ({
			status: "sent",
			version: "v",
		}));
		expect(report.sent).toBe(1);
		expect(await createOutbox(await queueOf(phone), SCOPE).acked()).toEqual([]);
	});

	it("a replacement that cannot be written leaves the old entry in line, as it was", async () => {
		const store = await queueOf(newPhone());
		let full = false;
		const outbox = createOutbox(
			{
				...store,
				commit: async (entries) => {
					if (full) throw new Error("disk is full");
					await store.commit(entries);
				},
			},
			SCOPE,
		);
		await outbox.enqueue(entry("a"));
		const [before] = await outbox.all();
		full = true;
		await expect(outbox.replace("a", entry("b"))).rejects.toThrow("full");
		expect(await outbox.all()).toEqual([before]);
		full = false;
		await outbox.replace("a", entry("b"));
		expect(await states(outbox)).toEqual([["b", "pending", null]]);
	});

	it("a rewrite that fails has parked nothing", async () => {
		const phone = newPhone();
		const first = createOutbox(await queueOf(phone), SCOPE);
		await first.enqueue(entry("a"));
		await first.enqueue(
			entry("b", {
				kind: "update",
				targetId: "a",
				baseVersion: { after: "a" },
			}),
		);
		phone.damage(fileOf(phone, SCOPE), `outbox:${SCOPE}:0000000001:a`, "stuck");
		const outbox = createOutbox(await queueOf(phone), SCOPE);
		await expect(outbox.rewrite(entry("a"))).rejects.toThrow(ValueDamaged);
		expect(await states(outbox)).toEqual([
			["a", "pending", "unwritable"],
			["b", "pending", null],
		]);
	});

	it("an entry whose row cannot be written is held and listed, and the others go", async () => {
		const phone = newPhone();
		const first = createOutbox(await queueOf(phone), SCOPE);
		await first.enqueue(entry("a"));
		await first.enqueue(
			entry("b", {
				kind: "update",
				targetId: "a",
				baseVersion: { after: "a" },
			}),
		);
		await first.enqueue(entry("filed", { chainOn: ["a"] }));
		await first.enqueue(entry("free"));
		phone.damage(fileOf(phone, SCOPE), `outbox:${SCOPE}:0000000001:a`, "stuck");
		const outbox = createOutbox(await queueOf(phone), SCOPE);
		const sent: string[] = [];
		const flush = () =>
			flushOutbox(entryOutbox(outbox), async (e) => {
				sent.push(e.clientId);
				return { status: "sent", version: "v" };
			});
		expect(await flush()).toMatchObject({ sent: 1, stopped: false });
		// Its send could not be counted, so it never left; nor did what waits for it.
		expect(sent).toEqual(["free"]);
		const left = [
			["a", "pending", "unwritable"],
			["b", "pending", null],
			["filed", "pending", null],
		];
		expect(await states(outbox)).toEqual(left);
		await flush();
		expect(sent).toEqual(["free"]);
		// Discard is the way out.
		await outbox.discard("a");
		expect(await states(outbox)).toEqual([
			["b", "conflict", "chain_lost"],
			["filed", "conflict", "chain_lost"],
		]);
	});

	it("an answer that cannot be noted holds its entry, which goes again under the same key", async () => {
		const store = await queueOf(newPhone());
		let stuck = false;
		const outbox = createOutbox(
			{
				...store,
				commit: async (entries) => {
					const acked = [...entries].find(([k]) => k.startsWith("acked:"));
					if (stuck && acked) throw new ValueDamaged(acked[0]);
					await store.commit(entries);
				},
			},
			SCOPE,
		);
		const device = { bookedAt: 1, changes: [], changed: [] };
		await outbox.enqueue(entry("a", { device }));
		await outbox.enqueue(entry("free"));
		const sent: string[] = [];
		const flush = () =>
			flushOutbox(outbox, async (e) => {
				sent.push(e.clientId);
				return { status: "sent", version: "v" };
			});
		stuck = true;
		expect((await flush()).sent).toBe(1);
		expect(sent).toEqual(["a", "free"]);
		// The server took it, so nothing may call it unsent.
		expect(await states(outbox)).toEqual([["a", "sending", "unwritable_sent"]]);
		stuck = false;
		await flush();
		expect(sent).toEqual(["a", "free", "a"]);
		expect(await outbox.all()).toEqual([]);
	});

	it("rewriting a waiting entry is one write, and parks what was chained on the old body", async () => {
		const store = await queueOf(newPhone());
		const commit = jest.spyOn(store, "commit");
		const outbox = createOutbox(store, SCOPE);
		await outbox.enqueue(entry("a"));
		await outbox.enqueue(
			entry("b", {
				kind: "update",
				targetId: "a",
				baseVersion: { after: "a" },
			}),
		);
		commit.mockClear();
		await outbox.rewrite(entry("a", { payload: { title: "new" } }));
		expect(commit).toHaveBeenCalledTimes(1);
		expect((await outbox.all())[0]?.payload).toEqual({ title: "new" });
		expect(await states(outbox)).toEqual([
			["a", "pending", null],
			["b", "conflict", "chain_lost"],
		]);
		expect(await outbox.rewrite(entry("gone"))).toBeNull();
		expect(await states(outbox)).toHaveLength(2);
	});

	// "database is locked" is over in a moment. It used to read as a damaged
	// entry, and the send or the discard did nothing and said nothing.
	it("a passing error rejects to whoever sends or discards, and the entry is as it was", async () => {
		const phone = newPhone();
		const store = await queueOf(phone);
		await createOutbox(store, SCOPE).enqueue(entry("a"));
		let locked = false;
		const busy = {
			...store,
			get: async (key: string) => {
				if (locked && key.startsWith("outbox:"))
					throw Object.assign(new Error("database is locked"), {
						errcode: 5,
					});
				return store.get(key);
			},
		};
		const outbox = createOutbox(busy, SCOPE);
		await outbox.all();
		locked = true;
		await expect(outbox.markSending("a")).rejects.toThrow("locked");
		await expect(outbox.discard("a")).rejects.toThrow("locked");
		await expect(outbox.all()).rejects.toThrow("locked");
		locked = false;
		expect(await states(outbox)).toEqual([["a", "pending", null]]);
		// A flush stops there too, rather than hold the entry as damaged.
		const passing = async () => {
			throw new Error("database is locked");
		};
		await expect(
			flushOutbox({ ...outbox, markSending: passing }, async () => ({
				status: "sent",
			})),
		).rejects.toThrow("locked");
		await outbox.markSending("a");
		expect(await states(outbox)).toEqual([["a", "sending", null]]);
		await outbox.discard("a");
		expect(await states(outbox)).toEqual([]);
	});

	it("text that is no entry is listed as unreadable", async () => {
		const store = await queueOf(newPhone());
		await store.set(`outbox:${SCOPE}:0000000001:a`, "{half");
		const outbox = createOutbox(store, SCOPE);
		expect(await states(outbox)).toEqual([["a", "conflict", "unreadable"]]);
		await outbox.discard("a");
		expect(await store.keys("outbox:")).toEqual([]);
	});

	it("the outbox does not take a store that is not ready for damaged entries", async () => {
		const phone = newPhone();
		const outbox = createOutbox(await queueOf(phone), SCOPE);
		await outbox.enqueue(entry("a"));
		// The damage ends the connection, and the file cannot be opened again now.
		phone.damage(fileOf(phone, SCOPE), `outbox:${SCOPE}:0000000001:a`);
		phone.secrets.failing.get = true;
		await expect(outbox.all()).rejects.toThrow(StoreNotReady);
	});
});
