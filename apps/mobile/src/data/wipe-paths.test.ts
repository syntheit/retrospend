import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	MemoryStore,
	SINGLE_ROW_IDS,
	TABLE_NAMES,
	type TableName,
} from "@retrospend/engine";
import type { DeviceApi } from "@retrospend/engine/device";
import { fixtureRow } from "@retrospend/engine/fixtures";
import { clearStaleServerOnFirstRun } from "@/auth/first-run";
import { entryOutbox } from "@/features/entry/send";
import { cipherFake } from "../../test/cipherFake";
import { expense, fakeDeviceApi } from "../../test/deviceApi";
import { nodeDriver, removeDir, tempDir } from "../../test/nodeSqlite";
import {
	createDeviceEngine,
	type DeviceEngine,
	engineFor,
} from "./device-engine";
import {
	CACHE_FILE,
	createDeviceStore,
	DURABLE_FILE,
	DURABLE_KEY,
	FILE_OF,
	openDurable,
	PLAIN_FILE,
} from "./device-store";
import type { SqlDriver } from "./engine-db/driver";
import { engineFileName, engineKeyName, engineScope } from "./engine-db/names";
import {
	createPersistence,
	loadEngineDb,
	SCHEMA_VERSION,
	UPGRADES,
} from "./engine-db/persist";
import { readIndex } from "./engine-db/secrets";
import { openEngineStorage } from "./engine-db/storage";
import { sweepEngineDbs } from "./engine-db/sweep";
import { createOutbox } from "./outbox";
import { StoreNotReady, ValueDamaged } from "./store";
import { flushOutbox } from "./sync";

// PR0 of docs/roadmap/slice-k9-core.md: every way the phone's disk copy is
// wiped today, and which tables each takes with it. These are characterization
// tests: each path is seeded with a row in every table the engine knows
// (TABLE_NAMES, 25 of them) plus cursors and a finished pull, then triggered,
// and what is left is read back from the file itself. Today every wipe path
// takes the whole file (every table, the cursors and the pull-complete flag),
// with one exception that is not a wipe: a schema upgrade step drops only the
// tables it names (UPGRADES). K9-core PR5 adds tables, so a PR that adds one
// to the engine must also decide how each path below treats it.
//
// "Now" is frozen. No money is read here: the rows are fixtures, and the one
// pull each engine makes serves an ARS expense (1,000.00 on Oct 5).

const NOW = new Date("2026-10-15T15:00:00.000Z");
const ORIGIN = "https://money.example.test";
const U1 = engineScope(ORIGIN, "u1");
const SORTED_TABLES = [...TABLE_NAMES].sort();
const E1 = expense("e1", "1000", "2026-10-05T15:00:00.000Z");
const page = (items: unknown[], cursor = "c1") => ({ items, cursor });

let dir: string;
beforeEach(() => {
	jest.useFakeTimers({ now: NOW });
	jest.spyOn(console, "warn").mockImplementation(() => {});
	dir = tempDir();
});
afterEach(async () => {
	// Engines made through engineFor stay in module tables: end them all.
	if (lastPhone) await sweepEngineDbs(null, lastPhone.deps);
	lastPhone = null;
	jest.useRealTimers();
	jest.restoreAllMocks();
	removeDir(dir);
});

type Phone = ReturnType<typeof cipherFake>;
let lastPhone: Phone | null = null;
function newPhone(): Phone {
	lastPhone = cipherFake(dir);
	return lastPhone;
}

const idFor = (table: TableName) => SINGLE_ROW_IDS[table] ?? "r1";

/** What the engine's disk copy for `scope` holds, read from the file itself, and whether it is whole. */
async function held(phone: Phone, scope: string) {
	const storage = await openEngineStorage(phone.deps, scope, {
		cursors: () => ({}),
		onDegraded: () => {},
	});
	if (!storage) throw new Error("No disk copy");
	await storage.dispose({ wipe: false });
	const { loaded } = storage;
	return {
		tables: Object.keys(loaded.rows).sort(),
		cursors: loaded.cursors,
		complete: loaded.complete,
	};
}

/** A whole disk copy with a row in every table, written by the real persistence. */
async function seed(phone: Phone, scope: string) {
	const cursors = { expenses: "seeded-cursor" };
	const storage = await openEngineStorage(phone.deps, scope, {
		cursors: () => cursors,
		onDegraded: () => {},
	});
	if (!storage) throw new Error("No disk copy");
	const store = new MemoryStore({
		rows: storage.loaded.rows,
		onCommit: (changes) => storage.persistence.commit(changes),
	});
	await store.transaction(async (tx) => {
		for (const table of TABLE_NAMES)
			tx.put(table, fixtureRow(table, idFor(table)) as never);
	});
	storage.persistence.finishPull();
	await storage.dispose({ wipe: false });
	expect(await held(phone, scope)).toEqual({
		tables: SORTED_TABLES,
		cursors,
		complete: true,
	});
}

const keyOf = (phone: Phone, scope: string) =>
	phone.secrets.values.get(engineKeyName(scope));

function launch(phone: Phone, api: DeviceApi, scope = U1): DeviceEngine {
	return createDeviceEngine(api, "u1", Date.now, {
		storage: (hooks) => openEngineStorage(phone.deps, scope, hooks),
	});
}

const gone = (phone: Phone, scope: string) => {
	expect(phone.files.has(engineFileName(scope))).toBe(false);
	expect(keyOf(phone, scope)).toBeUndefined();
};

describe("the engine wipes its disk copy (engine.ts)", () => {
	// Deleting `await old?.dispose({ wipe: true })` in startOver (or passing
	// wipe: false) keeps the seeded tables and the old key.
	it("a 410 wipes every table and the key, then the new pull writes only what the server sent", async () => {
		const phone = newPhone();
		await seed(phone, U1);
		const oldKey = keyOf(phone, U1);
		const server = fakeDeviceApi({
			expensePages: [page([E1], "c9")],
			fail: {
				route: "expenses",
				pull: 1,
				error: Object.assign(new Error("gone"), {
					code: "sync_reset_required",
				}),
			},
		});
		const engine = launch(phone, server.api);
		await engine.pull();
		expect(engine.status).toBe("ready");
		await engine.dispose({ wipe: false });
		expect(keyOf(phone, U1)).toMatch(/^[0-9a-f]{64}$/);
		expect(keyOf(phone, U1)).not.toBe(oldKey);
		// Settings, the owed totals, the expense and the rate sync marker (no
		// rate rows, the fake serves none): none of the 25 seeded rows is left.
		// Without the wipe, the seeded rows of the other 21 tables would be
		// here too, and the first request would have carried the seeded cursor.
		expect((await held(phone, U1)).tables).toEqual([
			"expenses",
			"owed",
			"rateSync",
			"settings",
		]);
		expect(server.calls.filter((c) => c.startsWith("expenses"))).toEqual([
			"expenses(seeded-cursor)",
			"expenses(-)",
		]);
	});

	// Deleting `given?.dispose({ wipe: true })` in the onDegraded hook leaves
	// the file and the key on a disk the engine has given up on.
	it("a disk copy given up deletes the whole file and key, and the engine goes on in memory with its rows", async () => {
		const phone = newPhone();
		await seed(phone, U1);
		const failing = { on: false };
		const open = phone.deps.openFile;
		phone.deps.openFile = (name) => {
			const driver: SqlDriver = open(name);
			return {
				...driver,
				transaction: (fn) => {
					if (failing.on)
						throw Object.assign(new Error("full"), { errcode: 13 });
					return driver.transaction(fn);
				},
			};
		};
		const engine = launch(
			phone,
			fakeDeviceApi({ expensePages: [page([E1])] }).api,
		);
		failing.on = true;
		await engine.pull();
		await Promise.resolve();
		gone(phone, U1);
		expect(await readIndex(phone.secrets)).toEqual([]);
		// The engine kept the rows the file had loaded: still a whole copy in memory.
		expect(engine.status).toBe("ready");
		failing.on = false;
		// Nothing of the seeded copy is on disk any more: a new launch starts empty.
		expect(await held(phone, U1)).toEqual({
			tables: [],
			cursors: {},
			complete: false,
		});
	});

	// Deleting `await opened?.dispose({ wipe: true })` in attach's catch leaves
	// a file the store refuses on disk, to fail the same way next launch.
	it("rows the store will not take wipe the whole file and key, and the engine starts empty with no cursor", async () => {
		const phone = newPhone();
		await seed(phone, U1);
		const server = fakeDeviceApi({ expensePages: [page([E1])] });
		const engine = createDeviceEngine(server.api, "u1", Date.now, {
			storage: async (hooks) => {
				const real = await openEngineStorage(phone.deps, U1, hooks);
				if (!real) return null;
				// What the real load cannot produce (persist refuses it first): a
				// settings row the store itself refuses.
				return {
					...real,
					loaded: {
						...real.loaded,
						rows: {
							...real.loaded.rows,
							settings: [{ id: "not-user" } as never],
						},
					},
				};
			},
		});
		await engine.pull();
		expect(engine.status).toBe("ready");
		gone(phone, U1);
		// Empty in memory: the seeded cursor was dropped with the rows.
		expect(server.calls.filter((c) => c.startsWith("expenses"))).toEqual([
			"expenses(-)",
		]);
	});
});

describe("the load wipes a file it cannot trust (persist.ts)", () => {
	const OWNER = "owner-1";
	const file = () => join(dir, "engine.db");

	/** A whole file written by the real persistence: a row in every table, cursors, a finished pull. */
	async function wholeFile() {
		const driver = nodeDriver(file());
		const loaded = loadEngineDb(driver, OWNER);
		const cursors = { expenses: "seeded-cursor" };
		const persistence = createPersistence(driver, loaded, {
			cursors: () => cursors,
			onDegraded: () => {},
		});
		const store = new MemoryStore({
			onCommit: (changes) => persistence.commit(changes),
		});
		await store.transaction(async (tx) => {
			for (const table of TABLE_NAMES)
				tx.put(table, fixtureRow(table, idFor(table)) as never);
		});
		persistence.finishPull();
		return driver;
	}
	const rowCount = (driver: SqlDriver) =>
		driver.all<{ n: number }>("SELECT count(*) AS n FROM rows")[0]?.n;
	const metaKeys = (driver: SqlDriver) =>
		driver
			.all<{ key: string }>("SELECT key FROM meta ORDER BY key")
			.map((r) => r.key);

	it("control: an untouched file loads all 25 tables, its cursors and its finished flag", async () => {
		const driver = await wholeFile();
		const back = loadEngineDb(driver, OWNER);
		expect(back.wiped).toBe(false);
		expect(Object.keys(back.rows).sort()).toEqual(SORTED_TABLES);
		expect(back.rowCount).toBe(TABLE_NAMES.length);
		expect(back.cursors).toEqual({ expenses: "seeded-cursor" });
		expect(back.complete).toBe(true);
		driver.close();
	});

	// Deleting the `reset(driver, owner)` in loadEngineDb's catch (:207, :223)
	// leaves every seeded row, cursor and flag in place for each cause.
	it.each<[string, (d: SqlDriver) => void, string?]>([
		[
			"a schema version that is not ours and has no upgrade step (:106)",
			(d) => d.run("UPDATE meta SET value = '2' WHERE key = 'schemaVersion'"),
		],
		["another owner's file (:107)", () => undefined, "owner-2"],
		[
			"cursors that are not an object of text (:119)",
			(d) => d.run("UPDATE meta SET value = '[1]' WHERE key = 'cursors'"),
		],
		[
			"a row of a table the engine does not list: a table missing from TABLES (:128-136)",
			(d) =>
				d.run(
					"INSERT INTO rows (tbl, id, json) VALUES ('vault_record', 'v1', '{\"id\":\"v1\"}')",
				),
		],
		[
			"a row whose id is not its key (:136)",
			(d) => d.run("UPDATE rows SET id = 'other' WHERE tbl = 'expenses'"),
		],
		[
			"a row that is not JSON (:223)",
			(d) => d.run("UPDATE rows SET json = 'not json' WHERE tbl = 'expenses'"),
		],
	])(
		"%s empties every table, the cursors and the flag",
		async (_why, damage, owner = OWNER) => {
			const driver = await wholeFile();
			damage(driver);
			const back = loadEngineDb(driver, owner);
			expect(back).toMatchObject({
				wiped: true,
				rowCount: 0,
				rows: {},
				cursors: {},
				complete: false,
			});
			// On disk: no row of any table, and only the two keys a new file starts with.
			expect(rowCount(driver)).toBe(0);
			expect(metaKeys(driver)).toEqual(["origin", "schemaVersion"]);
			driver.close();
		},
	);

	it("a table missing from TABLES today is `vault_record`: adding the table to the engine changes this pin on purpose", () => {
		expect((TABLE_NAMES as readonly string[]).includes("vault_record")).toBe(
			false,
		);
	});

	// The one load that keeps rows: an upgrade step drops only the tables it
	// names. Changing UPGRADES or SCHEMA_VERSION changes this pin.
	it("the schema steps today drop only the tables they name, and the file is at 8", async () => {
		expect(SCHEMA_VERSION).toBe("8");
		expect(UPGRADES.map((u) => [u.from, u.to, [...u.repull]])).toEqual([
			["3", "4", ["accounts", "legs", "transfers", "wealthTransfers"]],
			["4", "5", ["categories"]],
			["5", "6", ["budgetMovements"]],
			["6", "7", ["envelopes"]],
			["7", "8", ["budgetBooks"]],
		]);
		const driver = await wholeFile();
		driver.run("UPDATE meta SET value = '7' WHERE key = 'schemaVersion'");
		const back = loadEngineDb(driver, OWNER);
		expect(back.wiped).toBe(false);
		expect(Object.keys(back.rows).sort()).toEqual(
			SORTED_TABLES.filter((t) => t !== "budgetBooks"),
		);
		// Its cursor goes with its rows, the others stay, and the copy is not whole.
		expect(back.cursors).toEqual({ expenses: "seeded-cursor" });
		expect(back.complete).toBe(false);
		driver.close();
	});
});

describe("an unreadable file (storage.ts)", () => {
	// Deleting `await wipeScope(deps, scope)` in openEngineStorage's catch
	// leaves the file and key of a file that cannot be read.
	it("a SQL failure on load deletes the whole file and key, and the engine runs without a disk copy", async () => {
		const phone = newPhone();
		await seed(phone, U1);
		const open = phone.deps.openFile;
		let corrupt = true;
		phone.deps.openFile = (name) => {
			const driver: SqlDriver = open(name);
			return {
				...driver,
				all: <T extends object>(
					sql: string,
					params?: readonly (string | number | null)[],
				) => {
					if (corrupt && sql.startsWith("SELECT count(*) AS n FROM meta"))
						throw Object.assign(new Error("malformed"), { errcode: 11 });
					return driver.all<T>(sql, params);
				},
			};
		};
		const storage = await openEngineStorage(phone.deps, U1, {
			cursors: () => ({}),
			onDegraded: () => {},
		});
		expect(storage).toBeNull();
		expect(phone.logs).toContainEqual({
			what: "database unreadable, running without one",
			code: "corrupt",
		});
		gone(phone, U1);
		corrupt = false;
		expect(await held(phone, U1)).toEqual({
			tables: [],
			cursors: {},
			complete: false,
		});
	});
});

describe("an account switch on one client (device-engine.ts)", () => {
	// Changing `wipe: h === held` to false keeps the signed-out account's file
	// and key on the phone for the next person.
	it("disposes the client's own earlier engine with a wipe: the old account's whole file and key go", async () => {
		const phone = newPhone();
		const { client } = fakeDeviceApi({ expensePages: [page([E1])] });
		const first = engineFor(client, "u1", ORIGIN, phone.deps);
		await first.pull();
		expect((await held(phone, U1)).tables).toContain("expenses");
		const u2 = engineScope(ORIGIN, "u2");
		const second = engineFor(client, "u2", ORIGIN, phone.deps);
		await second.pull();
		expect(first.disposed).toBe(true);
		expect(second.disposed).toBe(false);
		gone(phone, U1);
		expect([...phone.files.keys()]).toEqual([engineFileName(u2)]);
		expect(await readIndex(phone.secrets)).toEqual([u2]);
	});

	// Changing the rival's `wipe` to true (every h) would delete the file the
	// new engine is about to open.
	it("closes an engine another client made for the same account without a wipe: its file and key stay for the new engine", async () => {
		const phone = newPhone();
		const rival = fakeDeviceApi({ expensePages: [page([E1])] }).client;
		const mine = fakeDeviceApi({ expensePages: [page([E1])] }).client;
		const background = engineFor(rival, "u1", ORIGIN, phone.deps);
		await background.pull();
		const key = keyOf(phone, U1);
		const next = engineFor(mine, "u1", ORIGIN, phone.deps);
		// The file opens once the rival has closed: a whole copy, ready with no network.
		for (let i = 0; i < 1000 && next.status === "idle"; i += 1)
			await Promise.resolve();
		expect(background.disposed).toBe(true);
		expect(next.status).toBe("ready");
		expect(keyOf(phone, U1)).toBe(key);
		expect([...phone.files.keys()]).toEqual([engineFileName(U1)]);
	});
});

describe("the sign-out sweep (sweep.ts)", () => {
	const B = engineScope(ORIGIN, "u-other");

	// Deleting `await dispose()` for live engines, or `wipeScope` for the
	// index, leaves tables behind for the next person on the phone.
	it("with nobody signed in wipes every table of every account, and ends the running engine", async () => {
		const phone = newPhone();
		await seed(phone, B);
		const { client } = fakeDeviceApi({ expensePages: [page([E1])] });
		const engine = engineFor(client, "u1", ORIGIN, phone.deps);
		await engine.pull();
		expect((await held(phone, U1)).tables).toContain("expenses");
		await sweepEngineDbs(null, phone.deps);
		expect(engine.disposed).toBe(true);
		expect(phone.files.size).toBe(0);
		for (const scope of [U1, B]) gone(phone, scope);
		expect(await readIndex(phone.secrets)).toEqual([]);
	});

	it("keeping one account leaves all 25 of its tables, the cursors and the finished flag, and wipes the others whole", async () => {
		const phone = newPhone();
		await seed(phone, U1);
		await seed(phone, B);
		await sweepEngineDbs(B, phone.deps);
		gone(phone, U1);
		expect(await held(phone, B)).toEqual({
			tables: SORTED_TABLES,
			cursors: { expenses: "seeded-cursor" },
			complete: true,
		});
	});
});

describe("the key-value store (device-store.ts)", () => {
	const plainPath = () => join(dir, PLAIN_FILE);
	const SECRET = "Dinner with Ana, ARS 1000";
	const OLD: Record<string, string> = {
		"app:first-run": "2026-10-01",
		"cache:https://s|u1:home": SECRET.repeat(400),
		"outbox:https://s|u1:000001": JSON.stringify({ title: SECRET }),
		"outbox:https://s|u1:000002": "\u{1F35D} caf\u00e9",
		"ui.search.recent": '["rent"]',
	};

	/** What the build before this one left: expo-sqlite/kv-store's own table, in a plain file. */
	function seedPlain(entries = OLD) {
		const plain = nodeDriver(plainPath());
		plain.exec(
			"CREATE TABLE IF NOT EXISTS storage (key TEXT PRIMARY KEY NOT NULL, value TEXT); PRAGMA user_version = 1",
		);
		plain.runMany(
			"INSERT INTO storage (key, value) VALUES (?, ?)",
			Object.entries(entries),
		);
		plain.close();
	}
	const lost = jest.fn();
	beforeEach(() => lost.mockClear());
	/** One JS context of the app. A new process unless the test names one. */
	let processes = 0;
	const start = (phone: Phone, allowPlain = false, process?: number) => {
		processes += 1;
		return createDeviceStore(phone.deps, {
			allowPlain,
			process: process ?? processes,
			report: lost,
		});
	};
	async function contents(phone: Phone, process?: number) {
		const { store } = start(phone, false, process);
		const all: Record<string, string | null> = {};
		// Keys of one file at a time: no prefix of its own means the durable one.
		for (const prefix of ["cache:", "ui.", ""])
			for (const key of await store.keys(prefix))
				all[key] = await store.get(key);
		return all;
	}
	const noPlainFile = () => {
		for (const suffix of ["", "-journal", "-wal", "-shm"])
			expect(existsSync(plainPath() + suffix)).toBe(false);
	};
	/** The phone's drivers with some calls on one file changed. */
	function patched(
		phone: Phone,
		file: string,
		change: (driver: SqlDriver) => Partial<SqlDriver>,
	): Phone {
		const openFile = (name: string) => {
			const driver = phone.deps.openFile(name);
			return name === file ? { ...driver, ...change(driver) } : driver;
		};
		return { ...phone, deps: { ...phone.deps, openFile } };
	}

	it("keeps entries across starts in a file keyed from the keystore, and never opens without the key", async () => {
		const phone = newPhone();
		const { store } = start(phone);
		await store.set("b", "1");
		await store.set("b", "2");
		await store.set("a", "3");
		await store.set("gone", "4");
		await store.delete("gone");
		expect(await store.get("gone")).toBeNull();
		expect(await contents(phone)).toEqual({ a: "3", b: "2" });
		const key = phone.secrets.values.get(DURABLE_KEY);
		expect(key).toMatch(/^[0-9a-f]{64}$/);
		expect(phone.files.get(DURABLE_FILE)).toBe(key);
		// One key for each file.
		expect(phone.draws()).toBe(2);
		noPlainFile();
		// The file it closed is the file the next one opened: nothing was damaged.
		expect(lost).not.toHaveBeenCalled();
	});

	describe("moving from the plain file", () => {
		it("carries every entry over and leaves no plain file once a later process opened the copy", async () => {
			const phone = newPhone();
			seedPlain();
			expect(await contents(phone)).toEqual(OLD);
			expect(await contents(phone)).toEqual(OLD);
			noPlainFile();
		});

		// Android answers a key from memory when it could not write it to disk.
		it("keeps the plain file for as long as the process that made the key runs", async () => {
			const phone = newPhone();
			seedPlain();
			const first = start(phone, false, 1001).store;
			await first.set("later", "1");
			const home = "cache:https://s|u1:home";
			await first.set(home, "newer");
			// Another JS context in the same process proves nothing about the disk.
			await contents(phone, 1001);
			expect(existsSync(plainPath())).toBe(true);
			// Nothing the app writes goes to it.
			expect(readFileSync(plainPath()).includes("later")).toBe(false);
			// The key never reached the disk: the next process finds none.
			phone.secrets.values.delete(DURABLE_KEY);
			// The cache kept its own key, and what it holds is newer than the copy.
			const back = { ...OLD, [home]: "newer" };
			expect(await contents(phone, 1002)).toEqual(back);
			expect(lost.mock.calls).toEqual([["key"]]);
			expect(existsSync(plainPath())).toBe(true);
			// That copy is proved by the process after it.
			expect(await contents(phone, 1003)).toEqual(back);
			noPlainFile();
			expect(lost).toHaveBeenCalledTimes(1);
		});

		// Every step (keystore, SQL, delete) is once the last thing the app did.
		// Deleting the plain file before the copy is committed fails here.
		it("loses nothing whichever step the app dies at, and the next start finishes", async () => {
			let steps = 0;
			for (let dieAt = 1; ; dieAt += 1) {
				// Two starts, since the second one removes the plain file.
				removeDir(dir);
				dir = tempDir();
				const phone = newPhone();
				seedPlain();
				steps = 0;
				const step = () => {
					steps += 1;
					if (steps >= dieAt) throw new Error("died");
				};
				const { deps } = phone;
				const dying = {
					...deps,
					secrets: {
						get: async (name: string) => {
							step();
							return deps.secrets.get(name);
						},
						set: async (name: string, value: string) => {
							step();
							await deps.secrets.set(name, value);
						},
						delete: deps.secrets.delete,
					},
					openFile: (name: string): SqlDriver => {
						step();
						const driver = deps.openFile(name);
						return {
							...driver,
							exec: (sql) => {
								step();
								driver.exec(sql);
							},
							all: <T extends object>(
								sql: string,
								params?: readonly (string | number | null)[],
							) => {
								step();
								return driver.all<T>(sql, params);
							},
							runMany: (sql, lists) => {
								driver.runMany(sql, lists.slice(0, 2));
								step();
								driver.runMany(sql, lists.slice(2));
							},
						};
					},
					deleteFile: (name: string) => {
						steps += 1;
						return steps < dieAt && deps.deleteFile(name);
					},
				};
				for (const process of [1001, 1002])
					await openDurable(dying, {
						allowPlain: false,
						process,
						report: lost,
					}).then(
						(driver) => driver.close(),
						() => undefined,
					);
				expect(await contents(phone)).toEqual(OLD);
				expect(await contents(phone)).toEqual(OLD);
				noPlainFile();
				if (steps < dieAt) break;
			}
			expect(lost).not.toHaveBeenCalled();
			// The walk covered the whole move, not only its first steps.
			expect(steps).toBeGreaterThan(25);
		});

		it("overwrites the rows even when the file cannot be deleted, and puts them in no journal", async () => {
			const phone = newPhone();
			seedPlain();
			let journal: boolean | null = null;
			const stuck = patched(phone, PLAIN_FILE, (driver) => {
				// Node's SQLite overwrites deleted rows unasked; a phone's may not.
				driver.exec("PRAGMA secure_delete = OFF");
				return {
					exec: (sql) => {
						if (!sql.startsWith("DELETE")) return driver.exec(sql);
						driver.exec("BEGIN");
						driver.exec(sql);
						journal = existsSync(`${plainPath()}-journal`);
						driver.exec("COMMIT");
					},
				};
			});
			stuck.deps.deleteFile = (name) =>
				name !== PLAIN_FILE && phone.deps.deleteFile(name);
			await contents(stuck);
			expect(readFileSync(plainPath()).includes("Dinner")).toBe(true);
			expect(await contents(stuck)).toEqual(OLD);
			expect(journal).toBe(false);
			expect(readFileSync(plainPath()).includes("Dinner")).toBe(false);
			// The file is still there, so the next start tries again.
			expect(await contents(phone)).toEqual(OLD);
			noPlainFile();
		});

		it("does not bring back what the app deleted when the plain file outlived the first start", async () => {
			const phone = newPhone();
			seedPlain();
			const stuck = patched(phone, PLAIN_FILE, (driver) => ({
				exec: (sql) => {
					if (sql.startsWith("DELETE")) throw new Error("in use");
					driver.exec(sql);
				},
			}));
			stuck.deps.deleteFile = (name) =>
				name !== PLAIN_FILE && phone.deps.deleteFile(name);
			await contents(stuck);
			const { store } = start(stuck);
			await store.delete("outbox:https://s|u1:000001");
			await store.set("ui.search.recent", "[]");
			const { "outbox:https://s|u1:000001": _sent, ...rest } = OLD;
			expect(await contents(phone)).toEqual({
				...rest,
				"ui.search.recent": "[]",
			});
			// The next start also finishes the removal.
			noPlainFile();
		});
	});

	// The outbox is the only copy of a write the server does not have yet.
	describe("as the only copy", () => {
		it("a write the disk refuses rejects, and is not kept in memory as if it were saved", async () => {
			const phone = newPhone();
			await start(phone).store.set("outbox:1", "old");
			const { store } = start(
				patched(phone, DURABLE_FILE, () => ({
					runAsync: async () => {
						throw Object.assign(new Error("full"), { errcode: 13 });
					},
				})),
			);
			await expect(store.set("outbox:1", "new")).rejects.toThrow("full");
			await expect(store.set("outbox:2", "new")).rejects.toThrow("full");
			expect(await store.get("outbox:1")).toBe("old");
			expect(await store.keys("")).toEqual(["outbox:1"]);
		});

		it("a durable value on a damaged page rejects alone, and calls that arrive meanwhile all succeed", async () => {
			const phone = newPhone();
			const { store } = start(phone);
			for (const n of ["1", "2", "3"]) await store.set(`outbox:${n}`, n);
			phone.damage(DURABLE_FILE, "outbox:2");
			// At once, so the healthy ones arrive while the connection is replaced.
			const all = await Promise.allSettled([
				store.get("outbox:2"),
				store.get("outbox:1"),
				store.set("outbox:4", "4"),
				store.get("outbox:3"),
				store.set("outbox:1", "one"),
				store.set("outbox:2", "over the damage"),
				store.get("outbox:1"),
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
			expect(await store.keys("outbox:")).toEqual([
				"outbox:1",
				"outbox:2",
				"outbox:3",
				"outbox:4",
			]);
			// Said once a run, and nothing was wiped.
			expect(lost.mock.calls).toEqual([["value"]]);
			expect(phone.draws()).toBe(2);
		});

		it("a long value that comes back without its end, and no error, is damaged too", async () => {
			const phone = newPhone();
			const { store } = start(phone);
			await store.set("outbox:1", "long".repeat(3000));
			await store.set("outbox:2", "2");
			phone.damage(DURABLE_FILE, "outbox:1", "cut");
			await expect(store.get("outbox:1")).rejects.toThrow(ValueDamaged);
			expect(await store.get("outbox:2")).toBe("2");
		});

		it("a damaged cache starts empty and goes on, and the durable file is not touched", async () => {
			const phone = newPhone();
			const { store, choices } = start(phone);
			await store.set("outbox:1", "kept");
			await store.set("cache:home", "old");
			await store.set("cache:people", "old");
			phone.damage(CACHE_FILE, "cache:home");
			const all = await Promise.all([
				store.get("cache:home"),
				store.set("cache:people", "new"),
				store.get("cache:people"),
				store.get("outbox:1"),
			]);
			expect(all).toEqual([null, undefined, "new", "kept"]);
			choices.set("people.segment", "projects");
			expect(await contents(phone)).toEqual({
				"cache:people": "new",
				"outbox:1": "kept",
				"ui.people.segment": "projects",
			});
			expect(lost).not.toHaveBeenCalled();
		});

		it("a cache file whose key does not open it starts empty too", async () => {
			const phone = newPhone();
			const { store } = start(phone);
			await store.set("outbox:1", "kept");
			await store.set("cache:home", "old");
			phone.files.set(CACHE_FILE, "someone else's key");
			expect(await contents(phone)).toEqual({ "outbox:1": "kept" });
		});

		it("both files damaged: the cache starts empty, the durable one loses only that value", async () => {
			const phone = newPhone();
			const { store } = start(phone);
			for (const key of ["outbox:1", "outbox:2", "cache:a", "cache:b"])
				await store.set(key, key);
			phone.damage(CACHE_FILE, "cache:a");
			phone.damage(DURABLE_FILE, "outbox:1");
			const next = start(phone).store;
			const all = await Promise.allSettled(
				["cache:a", "outbox:1", "cache:b", "outbox:2"].map((k) => next.get(k)),
			);
			expect(all).toEqual([
				{ status: "fulfilled", value: null },
				{ status: "rejected", reason: expect.any(ValueDamaged) },
				{ status: "fulfilled", value: null },
				{ status: "fulfilled", value: "outbox:2" },
			]);
		});

		it("every key the app uses has a file, and one nobody listed is durable", async () => {
			const phone = newPhone();
			const { store } = start(phone);
			const keys = [...Object.keys(FILE_OF), "nobody.listed"];
			for (const key of keys) await store.set(`${key}x`, "1");
			const inFile = (name: string) => {
				const file = nodeDriver(join(dir, name));
				const rows = file.all<{ key: string }>("SELECT key FROM storage");
				file.close();
				return rows.map(({ key }) => key).sort();
			};
			expect(inFile(CACHE_FILE)).toEqual([
				"cache:x",
				"retrospend.errorLogx",
				"ui.x",
			]);
			expect(inFile(DURABLE_FILE)).toEqual(
				keys
					.filter((k) => !["cache:", "ui.", "retrospend.errorLog"].includes(k))
					.map((k) => `${k}x`)
					.sort(),
			);
		});

		const SCOPE = "https://s|u1";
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
			const before = createOutbox(start(phone).store, SCOPE);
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
			phone.damage(DURABLE_FILE, `outbox:${SCOPE}:0000000001:bad`);
			phone.damage(DURABLE_FILE, `outboxSeq:${SCOPE}`);
			return { phone, outbox: createOutbox(start(phone).store, SCOPE) };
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
			const next = createOutbox(start(phone).store, SCOPE);
			expect(await states(next)).toEqual(left);
		});

		it("signing out with a damaged entry clears the outbox", async () => {
			const { phone, outbox } = await damagedOutbox();
			await outbox.clear();
			expect(await outbox.all()).toEqual([]);
			expect(await createOutbox(start(phone).store, SCOPE).all()).toEqual([]);
		});

		// One acked entry that reads but cannot be deleted used to reject every
		// snapshot, flush and Undo after it.
		it("an acked entry that cannot be deleted leaves the list all the same", async () => {
			const phone = newPhone();
			const names = ["undone", "pulled", "old", "older"];
			const device = { bookedAt: 1, changes: [], changed: [] };
			const first = createOutbox(start(phone).store, SCOPE);
			for (const id of names) {
				await first.enqueue(entry(id, { device }));
				await first.markSent(id, { version: "v" });
			}
			names.forEach((id, i) => {
				phone.damage(
					DURABLE_FILE,
					`acked:${SCOPE}:${String(i + 1).padStart(10, "0")}:${id}`,
					"stuck",
				);
			});
			const { store } = start(phone);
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
			expect(await createOutbox(start(phone).store, SCOPE).acked()).toEqual([]);
		});

		it("a replacement that cannot be written leaves the old entry in line, as it was", async () => {
			const { store } = start(newPhone());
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
			const first = createOutbox(start(phone).store, SCOPE);
			await first.enqueue(entry("a"));
			await first.enqueue(
				entry("b", {
					kind: "update",
					targetId: "a",
					baseVersion: { after: "a" },
				}),
			);
			phone.damage(DURABLE_FILE, `outbox:${SCOPE}:0000000001:a`, "stuck");
			const outbox = createOutbox(start(phone).store, SCOPE);
			await expect(outbox.rewrite(entry("a"))).rejects.toThrow(ValueDamaged);
			expect(await states(outbox)).toEqual([
				["a", "pending", "unwritable"],
				["b", "pending", null],
			]);
		});

		it("an entry whose row cannot be written is held and listed, and the others go", async () => {
			const phone = newPhone();
			const first = createOutbox(start(phone).store, SCOPE);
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
			phone.damage(DURABLE_FILE, `outbox:${SCOPE}:0000000001:a`, "stuck");
			const outbox = createOutbox(start(phone).store, SCOPE);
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
			const { store } = start(newPhone());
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
			expect(await states(outbox)).toEqual([
				["a", "sending", "unwritable_sent"],
			]);
			stuck = false;
			await flush();
			expect(sent).toEqual(["a", "free", "a"]);
			expect(await outbox.all()).toEqual([]);
		});

		it("rewriting a waiting entry is one write, and parks what was chained on the old body", async () => {
			const { store } = start(newPhone());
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
			const { store } = start(phone);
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
			const { store } = start(newPhone());
			await store.set(`outbox:${SCOPE}:0000000001:a`, "{half");
			const outbox = createOutbox(store, SCOPE);
			expect(await states(outbox)).toEqual([["a", "conflict", "unreadable"]]);
			await outbox.discard("a");
			expect(await store.keys("outbox:")).toEqual([]);
		});

		it("the outbox does not take a store that is not ready for damaged entries", async () => {
			const phone = newPhone();
			const { store } = start(phone);
			const outbox = createOutbox(store, "s");
			phone.secrets.failing.get = true;
			await expect(outbox.all()).rejects.toThrow(StoreNotReady);
		});

		it("a damaged entry in the plain file does not stop the others moving, and is reported", async () => {
			const phone = newPhone();
			seedPlain();
			const bad = "cache:https://s|u1:home";
			const damaged = patched(phone, PLAIN_FILE, (driver) => ({
				all: <T extends object>(
					sql: string,
					params?: readonly (string | number | null)[],
				) => {
					if (sql.includes("SELECT key, value") || params?.[0] === bad)
						throw Object.assign(new Error("malformed"), { errcode: 11 });
					return driver.all<T>(sql, params);
				},
			}));
			const { [bad]: _damaged, ...rest } = OLD;
			expect(await contents(damaged)).toEqual(rest);
			expect(lost.mock.calls).toEqual([["key"]]);
		});
	});

	describe("when it cannot open", () => {
		it("a keystore that cannot be read is not ready, wipes nothing, and opens once it can", async () => {
			const phone = newPhone();
			await start(phone).store.set("outbox:1", "kept");
			const key = phone.secrets.values.get(DURABLE_KEY);
			const { store } = start(phone);
			phone.secrets.failing.get = true;
			await expect(store.get("outbox:1")).rejects.toThrow(StoreNotReady);
			await expect(store.set("outbox:2", "x")).rejects.toThrow(StoreNotReady);
			await expect(store.keys("")).rejects.toThrow(StoreNotReady);
			phone.secrets.failing.get = false;
			expect(await store.get("outbox:1")).toBe("kept");
			expect(phone.secrets.values.get(DURABLE_KEY)).toBe(key);
		});

		it("a key that is gone (a restored backup) wipes the unreadable file and starts empty under a new key", async () => {
			const phone = newPhone();
			await start(phone).store.set("a", "1");
			const old = phone.secrets.values.get(DURABLE_KEY);
			phone.secrets.values.delete(DURABLE_KEY);
			expect(await contents(phone)).toEqual({});
			const key = phone.secrets.values.get(DURABLE_KEY);
			expect(key).not.toBe(old);
			expect(phone.files.get(DURABLE_FILE)).toBe(key);
			// Said once, by the start that found it, and not by the next one.
			expect(lost).toHaveBeenCalledTimes(1);
			await contents(phone);
			expect(lost).toHaveBeenCalledTimes(1);
		});

		it("a key that is there but does not open the file wipes nothing: the key is not gone", async () => {
			const phone = newPhone();
			await start(phone).store.set("outbox:1", "kept");
			const key = phone.secrets.values.get(DURABLE_KEY) ?? "";
			phone.secrets.values.set(DURABLE_KEY, "ab".repeat(32));
			await expect(start(phone).store.keys("")).rejects.toThrow(StoreNotReady);
			expect(phone.secrets.values.get(DURABLE_KEY)).toBe("ab".repeat(32));
			phone.secrets.values.set(DURABLE_KEY, key);
			expect(await contents(phone)).toEqual({ "outbox:1": "kept" });
			expect(lost).not.toHaveBeenCalled();
		});

		it("a wipe takes both files and their keys, whatever state they are in, and the store starts empty", async () => {
			const phone = newPhone();
			seedPlain();
			const { store } = start(phone, false, 1001);
			await store.set("outbox:1", "unsent");
			const keys = [...phone.secrets.values.values()];
			phone.files.set(DURABLE_FILE, "someone else's key");
			const broken = start(phone, false, 1001);
			await expect(broken.check()).rejects.toThrow(StoreNotReady);
			await broken.wipe();
			await broken.check();
			// Empty, also of what the plain file and the cache held.
			for (const prefix of ["outbox:", "cache:", "ui."])
				expect(await broken.store.keys(prefix)).toEqual([]);
			for (const key of keys)
				expect([...phone.secrets.values.values()]).not.toContain(key);
			expect(lost).not.toHaveBeenCalled();
			// The next start is no reinstall: the saved server stays.
			const dropServer = jest.fn(async () => {});
			await clearStaleServerOnFirstRun(start(phone).store, dropServer);
			expect(dropServer).not.toHaveBeenCalled();
			await broken.store.set("outbox:2", "new");
			expect(await start(phone).store.keys("outbox:")).toEqual(["outbox:2"]);
			noPlainFile();
		});

		it.each<[string, (phone: Phone) => () => void]>([
			[
				"the keystore deletes nothing",
				({ secrets }) => {
					secrets.failing.delete = true;
					return () => {
						secrets.failing.delete = false;
					};
				},
			],
			[
				"no file can be deleted",
				(phone) => {
					const { deleteFile } = phone.deps;
					phone.deps.deleteFile = () => false;
					return () => {
						phone.deps.deleteFile = deleteFile;
					};
				},
			],
		])(
			"a wipe that %s is said, holds the store shut and is finished by the next start",
			async (_why, fail) => {
				const phone = newPhone();
				const { store, wipe } = start(phone);
				await store.set("outbox:1", "unsent");
				const mend = fail(phone);
				await expect(wipe()).rejects.toThrow(StoreNotReady);
				await expect(store.get("outbox:1")).rejects.toThrow(StoreNotReady);
				await expect(start(phone).store.keys("outbox:")).rejects.toThrow(
					StoreNotReady,
				);
				mend();
				expect(await contents(phone)).toEqual({
					"app:first-run": "signing-out",
				});
			},
		);

		it.each([CACHE_FILE, PLAIN_FILE, "retrospend.cache.key"])(
			"a wipe that leaves only %s is not done",
			async (left) => {
				const phone = newPhone();
				const { store, wipe } = start(phone);
				await store.set("outbox:1", "unsent");
				await store.set("cache:1", "read");
				const { deleteFile, secrets } = phone.deps;
				phone.deps.deleteFile = (name) => name !== left && deleteFile(name);
				phone.deps.secrets = {
					...secrets,
					delete: async (name) => {
						if (name === left) throw new Error("keystore");
						await secrets.delete(name);
					},
				};
				await expect(wipe()).rejects.toThrow(StoreNotReady);
				Object.assign(phone.deps, { deleteFile, secrets });
				expect(await contents(phone)).toEqual({
					"app:first-run": "signing-out",
				});
			},
		);

		it("a wipe on a disk too full to take the note deletes all the same", async () => {
			const phone = newPhone();
			await start(phone).store.set("outbox:1", "unsent");
			let full = true;
			const { wipe, store } = start(
				patched(phone, "retrospend-store-lock.db", (driver) => ({
					exec: (sql) => {
						if (full && sql === "PRAGMA user_version = 1")
							throw Object.assign(new Error("full"), { errcode: 13 });
						driver.exec(sql);
					},
				})),
			);
			await wipe();
			full = false;
			expect(await store.keys("outbox:")).toEqual([]);
		});

		it("a wipe gets past a lock file that is damaged", async () => {
			const phone = newPhone();
			await start(phone).store.set("outbox:1", "unsent");
			phone.files.set("retrospend-store-lock.db", "damaged");
			const { wipe, store } = start(phone);
			await expect(store.keys("outbox:")).rejects.toThrow(StoreNotReady);
			await wipe();
			expect(await store.keys("outbox:")).toEqual([]);
		});

		// The key index still lists everything when the rows' own pages are gone.
		it("a file that lists its keys but takes no new row does not pass the check", async () => {
			const phone = newPhone();
			const { store } = start(phone);
			await store.set("outbox:1", "kept");
			let made = false;
			const damaged = patched(phone, DURABLE_FILE, (driver) => {
				let dead = false;
				return {
					runAsync: async (sql, params) => {
						dead = !made && sql.startsWith("INSERT");
						if (dead) throw new Error("SQL logic error");
						await driver.runAsync(sql, params);
					},
					all: <T extends object>(
						sql: string,
						params?: readonly (string | number | null)[],
					) => {
						if (dead) throw new Error("file is not a database");
						return driver.all<T>(sql, params);
					},
				};
			});
			damaged.deps.deleteFile = (name) => {
				made ||= name === DURABLE_FILE;
				return phone.deps.deleteFile(name);
			};
			const broken = start(damaged);
			expect(await broken.store.keys("outbox:")).toEqual(["outbox:1"]);
			await expect(broken.check()).rejects.toThrow(ValueDamaged);
			await broken.wipe();
			expect(await broken.store.keys("outbox:")).toEqual([]);
			expect(await broken.store.keys("app:")).toEqual(["app:first-run"]);
		});

		it("no key and a file the system will not let us read yet wipes nothing", async () => {
			const phone = newPhone();
			await start(phone).store.set("outbox:1", "kept");
			const key = phone.secrets.values.get(DURABLE_KEY) ?? "";
			phone.secrets.values.delete(DURABLE_KEY);
			const locked = patched(phone, DURABLE_FILE, () => ({
				all: () => {
					throw Object.assign(new Error("unable to open"), { errcode: 14 });
				},
			}));
			await expect(start(locked).store.keys("")).rejects.toThrow(StoreNotReady);
			phone.secrets.values.set(DURABLE_KEY, key);
			expect(await contents(phone)).toEqual({ "outbox:1": "kept" });
			expect(lost).not.toHaveBeenCalled();
		});

		it("a new phone reports no loss", async () => {
			expect(await contents(newPhone())).toEqual({});
			expect(lost).not.toHaveBeenCalled();
		});

		it("the app's own store reports a loss in the error log", async () => {
			const phone = newPhone();
			await start(phone).store.set("outbox:1", "lost");
			phone.secrets.values.delete(DURABLE_KEY);
			jest.resetModules();
			jest.doMock("./engine-db/app-deps", () => ({
				appOpenDeps: () => phone.deps,
			}));
			try {
				const { createSqliteStore } =
					require("./sqlite-store") as typeof import("./sqlite-store");
				expect(await createSqliteStore().keys("outbox:")).toEqual([]);
				const { getErrorLog } =
					require("@/features/feedback/runtime") as typeof import("@/features/feedback/runtime");
				expect(await getErrorLog().recent()).toMatchObject([
					{ message: "Error: Unsent changes on this phone may be lost" },
				]);
			} finally {
				jest.dontMock("./engine-db/app-deps");
			}
		});

		it("a release build with no cipher refuses, writes nothing and leaves the plain entries for a build that has one", async () => {
			const phone = cipherFake(dir, { cipher: false });
			seedPlain();
			const before = readFileSync(plainPath());
			await expect(start(phone).store.set("a", "1")).rejects.toThrow(
				StoreNotReady,
			);
			expect(readFileSync(plainPath()).equals(before)).toBe(true);
		});

		it("a development build with no cipher goes on in the plain file", async () => {
			const phone = cipherFake(dir, { cipher: false });
			seedPlain();
			const { store, forgetPlain } = start(phone, true);
			expect(await store.get("app:first-run")).toBe("2026-10-01");
			await store.set("a", "1");
			await store.set("cache:a", "1");
			// Here that file is the store itself, not a leftover.
			await forgetPlain();
			const next = start(phone, true).store;
			expect(await next.get("a")).toBe("1");
			expect(await next.get("cache:a")).toBe("1");
		});

		it("a new development build with no cipher keeps its store across starts too", async () => {
			const phone = cipherFake(dir, { cipher: false });
			const { store, forgetPlain } = start(phone, true);
			await store.set("a", "1");
			await forgetPlain();
			for (const _again of [1, 2])
				expect(await start(phone, true).store.get("a")).toBe("1");
		});

		it("the choices screens read are not an empty answer before the store is open", async () => {
			const { store, choices } = start(newPhone());
			expect(() => choices.get("search.recent")).toThrow(StoreNotReady);
			await store.keys("cache:");
			expect(choices.get("search.recent")).toBeNull();
		});
	});

	// Without the lock the second context finds no key either, makes its own and
	// replaces the first one's: the first file is lost at the next start.
	it("two JS contexts opening a new store at once end up with one key and see each other's writes", async () => {
		const phone = newPhone();
		seedPlain();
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
		const app = start(phone).store;
		const task = start(phone).store;
		const [first, second] = await Promise.allSettled([
			app.set("from-app", "1"),
			task.set("from-task", "2"),
		]);
		expect(first.status).toBe("fulfilled");
		expect(second).toMatchObject({
			status: "rejected",
			reason: expect.any(StoreNotReady),
		});
		await task.set("from-task", "2");
		expect(await app.get("from-task")).toBe("2");
		expect(await task.get("from-app")).toBe("1");
		// One key for each file.
		expect(phone.draws()).toBe(2);
		expect(await contents(phone)).toEqual({
			...OLD,
			"from-app": "1",
			"from-task": "2",
		});
	});

	it("sign-out empties and removes the plain file, so nobody's data is copied from it later", async () => {
		const phone = newPhone();
		seedPlain();
		const { store, forgetPlain } = start(phone);
		await store.keys("outbox:");
		expect(existsSync(plainPath())).toBe(true);
		await forgetPlain();
		noPlainFile();
		phone.secrets.values.delete(DURABLE_KEY);
		expect(await start(phone).store.keys("outbox:")).toEqual([]);
	});

	it("sign-out's clear takes every choice a screen saved and leaves the outbox", async () => {
		const phone = newPhone();
		seedPlain();
		const { store, choices } = start(phone);
		const waiting = await store.keys("outbox:");
		// The entry an earlier build saved is read under the same name.
		expect(await store.get("ui.search.recent")).toBe('["rent"]');
		expect(choices.get("search.recent")).toBe('["rent"]');
		choices.set("settle.method", "cash");
		choices.set("people.segment", "projects");
		await choices.clear();
		expect(await store.keys("ui.")).toEqual([]);
		expect(choices.get("settle.method")).toBeNull();
		expect(await store.keys("outbox:")).toEqual(waiting);
	});
});
