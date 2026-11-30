import { join } from "node:path";
import {
	MemoryStore,
	SINGLE_ROW_IDS,
	TABLE_NAMES,
	type TableName,
} from "@retrospend/engine";
import type { DeviceApi } from "@retrospend/engine/device";
import { fixtureRow } from "@retrospend/engine/fixtures";
import { cipherFake } from "../../test/cipherFake";
import { expense, fakeDeviceApi } from "../../test/deviceApi";
import { nodeDriver, removeDir, tempDir } from "../../test/nodeSqlite";
import {
	createDeviceEngine,
	type DeviceEngine,
	engineFor,
} from "./device-engine";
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
