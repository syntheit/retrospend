import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Change } from "../port";
import {
	createDeviceEngine as create,
	type DeviceEngineOptions,
} from "./engine";
import { cursor, expense, fakeDeviceApi, SETTINGS } from "./fake-api";
import type { EngineStorage, LoadedEngine } from "./ports";

// PR0 of docs/roadmap/slice-k9-core.md: what run() does today, pinned so the
// K9-core PRs cannot change it unnoticed. These are characterization tests:
// they assert behavior that exists, not behavior anyone designed for protected
// accounts. When one fails after a K9-core PR, the PR changed a pinned rule:
// decide it on purpose and update the test and the plan.
//
// The clock is frozen at 2026-10-15 12:00 in Buenos Aires (15:00Z). The home
// currency is ARS and the rates are ARS blue (1,545 per USD from the table
// below), so the one rate row an unprotected pull stores is derived by hand:
// {ARS, blue, rate "1545"}.

const NOW = new Date("2026-10-15T15:00:00.000Z");

// The route names the driver asks, in the order it asks them, derived by hand
// from sync-pull.ts: settings, the shares snapshot, the 17 cursor entities in
// ENTITY_STEPS order (named by their PullApi route), then the rate table.
const ENTITY_ROUTES = [
	"categories",
	"recurringTemplates",
	"expenses",
	"accounts",
	"accountSnapshots",
	"accountLegs",
	"accountRateTypes",
	"budgetBooks",
	"envelopeGroups",
	"envelopes",
	"envelopeCategories",
	"budgetMovements",
	"bookPeriods",
	"monthCloses",
	"wealthTransfers",
	"payoffPlans",
	"transfers",
];
const FIRST_PULL_CALLS = [
	"settings",
	"shares",
	...ENTITY_ROUTES.map((r) => `${r}(-)`),
	"dailyRates",
];

const BLUE = {
	asOf: "2026-10-15T00:00:00.000Z",
	rates: [
		{
			id: "r1",
			currency: "ARS",
			type: "blue",
			date: "2026-10-15T00:00:00.000Z",
			unitsPerUsd: "1545",
		},
	],
};
const E1 = expense("e1", "1000", "2026-10-05T15:00:00.000Z");
const page = (items: unknown[], at = "c1") => ({
	items,
	tombstones: [],
	cursor: cursor(at),
	hasMore: false,
});

const warn = vi.fn<(what: string, detail?: string) => void>();
const createDeviceEngine = (
	api: Parameters<typeof create>[0],
	options: DeviceEngineOptions = {},
) => create(api, "u1", Date.now, { warn, ...options });

beforeEach(() => {
	vi.useFakeTimers({ now: NOW });
	warn.mockClear();
});
afterEach(() => {
	vi.useRealTimers();
});

/** A disk copy that records what the engine does to it, in order. */
function disk(loaded: Partial<LoadedEngine> = {}) {
	const events: string[] = [];
	const changes: Change[] = [];
	// A wiped file opens empty the next time, as the phone's does.
	let wiped = false;
	const dispose = vi.fn(async (options: { wipe: boolean }) => {
		if (options.wipe) wiped = true;
	});
	const opened: EngineStorage[] = [];
	const storage = async (): Promise<EngineStorage> => {
		const copy: EngineStorage = {
			loaded: wiped
				? { rows: {}, cursors: {}, complete: false }
				: {
						rows: {},
						complete: false,
						...loaded,
						cursors: { ...loaded.cursors },
					},
			persistence: {
				commit: (batch) => {
					changes.push(...batch);
				},
				beginPull: () => events.push("begin"),
				finishPull: () => events.push("finish"),
				abandonPull: () => events.push("abandon"),
				close: () => undefined,
			},
			dispose,
		};
		opened.push(copy);
		return copy;
	};
	const tables = () => [...new Set(changes.map((c) => c.table))];
	return { storage, events, changes, dispose, opened, tables };
}

/** Every /sync route answers 403 protected_account, the way the server answers a protected account. */
function refusedEverywhere() {
	const calls: string[] = [];
	const refusal = Object.assign(new Error("Advanced protection is on"), {
		status: 403,
		code: "protected_account",
	});
	const refuse = (name: string) => async () => {
		calls.push(name);
		throw refusal;
	};
	const api = {
		sync: new Proxy({}, { get: (_t, name: string) => refuse(name) }),
		currencies: {
			dailyRates: async () => {
				calls.push("dailyRates");
				return BLUE;
			},
		},
		figures: {
			read: async () => {
				calls.push("figures");
				throw refusal;
			},
		},
	} as unknown as Parameters<typeof create>[0];
	return { api, calls };
}

describe("run() for an unprotected account", () => {
	// Deleting `entities.rates = await pullRates(...)` in pullAll drops the last
	// call; deleting or reordering an ENTITY_STEPS row changes the list.
	it("asks settings, shares, the 17 entities and then the rate table, once each, and nothing else", async () => {
		const { api, calls } = fakeDeviceApi({
			expenses: [page([E1])],
			rates: BLUE,
		});
		const engine = createDeviceEngine(api);
		await engine.pull();
		expect(calls).toEqual(FIRST_PULL_CALLS);
		expect(engine.status).toBe("ready");
		expect(engine.generation).toBe(1);
	});

	// Deleting `storage?.persistence.finishPull()` after pullAll leaves the
	// disk copy never whole; deleting beginPull() before it fails the order.
	it("stores the rate table and finishes the disk copy only after the whole pull", async () => {
		const copy = disk();
		const { api } = fakeDeviceApi({ expenses: [page([E1])], rates: BLUE });
		await createDeviceEngine(api, { storage: copy.storage }).pull();
		expect(copy.events).toEqual(["begin", "finish"]);
		const rates = copy.changes.filter((c) => c.table === "rates");
		expect(rates).toEqual([
			{
				table: "rates",
				id: "r1",
				row: {
					id: "r1",
					currency: "ARS",
					type: "blue",
					rate: "1545",
					date: new Date("2026-10-15T00:00:00.000Z"),
				},
			},
		]);
		expect(copy.changes.find((c) => c.table === "rateSync")?.row).toEqual({
			id: expect.any(String),
			asOf: "2026-10-15T00:00:00.000Z",
		});
		// The expense row arrives with the pulled updatedAt as its version.
		expect(copy.changes.find((c) => c.table === "expenses")?.row).toMatchObject(
			{ id: "e1", version: E1.updatedAt },
		);
	});

	// Deleting `cursors[entity] = page.cursor` in pullEntity, or the engine
	// handing pullAll a fresh cursors object, makes the second pull ask for "-".
	it("keeps each entity's cursor, so the next pull asks only for what changed", async () => {
		const { api, calls } = fakeDeviceApi({
			expenses: [page([E1], "c1"), page([], "c2")],
			rates: BLUE,
		});
		let t = 0;
		const engine = create(api, "u1", () => t, { warn });
		await engine.pull();
		calls.length = 0;
		t += 1;
		await engine.pull();
		const asked = calls.filter((c) => c.startsWith("expenses"));
		expect(asked).toHaveLength(1);
		expect(asked[0]).toMatch(/^expenses\(.+\)$/);
		expect(asked[0]).not.toBe("expenses(-)");
		// The other entities moved to their own "<route>-0" cursor and are asked from it.
		expect(calls).toContain("categories(categories-0)");
		expect(calls[0]).toBe("settings");
		expect(calls.at(-1)).toBe("dailyRates");
	});

	// Deleting the catch's `status = ... "failed"` branch, or letting the error
	// through, changes what a failed rate pull leaves behind.
	it("a failed rate pull fails the whole run: the entity pages stay committed and the disk copy is not finished", async () => {
		const copy = disk();
		const { api, calls } = fakeDeviceApi({
			expenses: [page([E1])],
			rates: BLUE,
		});
		const rates = api.currencies as { dailyRates: () => Promise<unknown> };
		const served = rates.dailyRates;
		let down = true;
		rates.dailyRates = async () => {
			if (down) throw new Error("rates down");
			return served();
		};
		const engine = createDeviceEngine(api, { storage: copy.storage });
		await engine.pull();
		expect(engine.status).toBe("failed");
		expect(engine.generation).toBe(0);
		expect(copy.events).toEqual(["begin", "abandon"]);
		expect(copy.tables()).toContain("expenses");
		expect(copy.tables()).not.toContain("rates");
		expect(warn).toHaveBeenCalledWith("pull failed", "Error");
		// The next pull resumes from the cursors the entity pages saved.
		down = false;
		calls.length = 0;
		await engine.pull();
		expect(engine.status).toBe("ready");
		expect(calls).toContain("categories(categories-0)");
		expect(calls.filter((c) => c.startsWith("expenses"))).not.toContain(
			"expenses(-)",
		);
		expect(copy.tables()).toContain("rates");
	});

	// Deleting the `if (pulled && !disposed)` guard would compare after a failed
	// pull; deleting `pulled = true` would never compare.
	it("a failed pull ends run() at the catch: no figures are asked, no compare runs", async () => {
		const { api, calls } = fakeDeviceApi({
			expenses: [page([E1])],
			fail: {
				route: "expenses",
				pull: 1,
				error: new Error("offline"),
			},
		});
		const engine = createDeviceEngine(api);
		await engine.pull();
		expect(calls).toEqual([
			"settings",
			"shares",
			"categories(-)",
			"recurringTemplates(-)",
			"expenses(-)",
		]);
		expect(calls.some((c) => c.startsWith("figures"))).toBe(false);
		expect(calls).not.toContain("dailyRates");
		expect(engine.status).toBe("failed");
	});

	// Changing the catch's last line to `status = before` would leave a refresh
	// that already wrote (settings is its first write) looking ready.
	it("a refresh that fails after its first write leaves the copy failed, with its generation kept", async () => {
		const { api } = fakeDeviceApi({
			expenses: [page([E1])],
			rates: BLUE,
			fail: { route: "expenses", pull: 2, error: new Error("offline") },
		});
		const engine = createDeviceEngine(api);
		await engine.pull();
		expect(engine.status).toBe("ready");
		await engine.pull();
		expect(engine.status).toBe("failed");
		expect(engine.generation).toBe(1);
	});

	// Deleting the RESET_REQUIRED branch (rethrowing every error) leaves the old
	// rows and cursors in place; deleting `startOver` skips the wipe.
	it("a 410 wipes the disk copy, reopens it and pulls every entity again from the start, once", async () => {
		const copy = disk({
			cursors: { expenses: "stale" },
			complete: true,
			rows: {},
		});
		const { api, calls } = fakeDeviceApi({
			expenses: [page([E1])],
			rates: BLUE,
			fail: {
				route: "expenses",
				pull: 1,
				error: Object.assign(new Error("gone"), {
					code: "sync_reset_required",
				}),
			},
		});
		const engine = createDeviceEngine(api, { storage: copy.storage });
		await engine.pull();
		expect(copy.opened).toHaveLength(2);
		expect(copy.dispose).toHaveBeenCalledTimes(1);
		expect(copy.dispose).toHaveBeenCalledWith({ wipe: true });
		// The first request used the saved cursor; after the reset none is sent.
		expect(calls.filter((c) => c.startsWith("expenses"))).toEqual([
			"expenses(stale)",
			"expenses(-)",
		]);
		expect(calls.at(-1)).toBe("dailyRates");
		expect(engine.status).toBe("ready");
	});

	// Deleting the `report = await pullAll` retry guard or the code check turns
	// this into a loop or a throw; there is exactly one retry.
	it("a second 410 in the retry ends the run: one wipe, no third attempt", async () => {
		const copy = disk();
		const { api } = fakeDeviceApi({ rates: BLUE });
		let asked = 0;
		(api.sync as unknown as Record<string, unknown>).expenses = async () => {
			asked += 1;
			throw Object.assign(new Error("gone"), { code: "sync_reset_required" });
		};
		const engine = createDeviceEngine(api, { storage: copy.storage });
		await engine.pull();
		expect(asked).toBe(2);
		expect(copy.dispose).toHaveBeenCalledTimes(1);
		expect(engine.status).toBe("failed");
		expect(warn).toHaveBeenCalledWith("pull failed", "Error");
	});
});

describe("run() when every /sync route answers 403 (a protected account today)", () => {
	// Deleting the throw path (swallowing the 403 in pullAll's caller) would
	// ask shares and the entities next.
	it("stops at the first request: nothing after settings is asked, not shares, not an entity, not the rate table", async () => {
		const { api, calls } = refusedEverywhere();
		const engine = createDeviceEngine(api);
		await engine.pull();
		expect(calls).toEqual(["settings"]);
		expect(engine.status).toBe("failed");
		expect(engine.generation).toBe(0);
		expect(warn).toHaveBeenCalledWith("pull failed", "Error");
	});

	// No backoff exists: this is the loop hazard PR3's "403 means not ready"
	// answers. Deleting `pulledAt === null ||` from pullIfStale would stop it.
	it("asks again on every pullIfStale: a failed pull is never remembered, so nothing slows a protected account's retries", async () => {
		const { api, calls } = refusedEverywhere();
		const engine = createDeviceEngine(api);
		await engine.pullIfStale();
		await engine.pullIfStale();
		await engine.pullIfStale();
		expect(calls).toEqual(["settings", "settings", "settings"]);
		expect(engine.pullsBegun).toBe(3);
	});

	// Deleting the RESET_REQUIRED code check (treating every error as a reset)
	// would wipe the copy of an account the server merely refused.
	it("a 403 is not a reset: the disk copy is not wiped and keeps its cursors and its ready state", async () => {
		const copy = disk({
			cursors: { expenses: "c1" },
			complete: true,
		});
		const { api, calls } = refusedEverywhere();
		const engine = createDeviceEngine(api, { storage: copy.storage });
		await engine.pull();
		expect(copy.dispose).not.toHaveBeenCalled();
		expect(copy.opened).toHaveLength(1);
		// A whole copy from an earlier pull stays "ready": the refused pull wrote nothing.
		expect(engine.status).toBe("ready");
		expect(copy.events).toEqual(["begin", "abandon"]);
		expect(copy.changes).toEqual([]);
		expect(calls).toEqual(["settings"]);
	});

	// Deleting `pulled`'s guard around compareEntries would run a compare (and
	// ask /figures) after a refused pull.
	it("asks no figures and compares nothing", async () => {
		const { api, calls } = refusedEverywhere();
		const engine = createDeviceEngine(api);
		await engine.pull();
		expect(calls).not.toContain("figures");
		expect(engine.lastCompare).toBeNull();
	});
});

// Not part of run(): the settings the fake serves are the ones the tests above
// pull, so a change to the fake's defaults cannot silently change them.
describe("the fixtures these pins stand on", () => {
	it("serve ARS in Buenos Aires with the month starting on the 1st", () => {
		expect(SETTINGS).toMatchObject({
			homeCurrency: "ARS",
			timeZone: "America/Argentina/Buenos_Aires",
			startDay: 1,
		});
	});
});
