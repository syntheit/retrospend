import { memoryStore } from "@retrospend/device-sync";
import type {
	Action,
	Issue,
	Outcome,
	ProtectedStore,
	SyncResult,
} from "@retrospend/device-sync/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startDrive } from "./drive";

const NOW = Date.parse("2026-12-24T12:00:00.000Z");
const none = (status: SyncResult["status"]): SyncResult => ({
	pulled: 0,
	sent: 0,
	issues: 0,
	status,
});

/** A store that says what it was asked; `rows` changes when a write is told to. */
function world() {
	const log: string[] = [];
	const listeners = new Set<() => void>();
	const change = () => {
		for (const tell of listeners) tell();
	};
	let status: SyncResult["status"] = "ok";
	let onSync: (() => Promise<void>) | undefined;
	let writes: (action: Action) => boolean = () => false;
	const issues: Issue[] = [];
	const store: ProtectedStore = {
		async read({ route }): Promise<Outcome> {
			log.push(`read ${route.join(".")}`);
			return { ok: true, value: { items: [], nextCursor: null } };
		},
		async write(action): Promise<Outcome> {
			log.push(`${action.job ?? "write"} ${action.route.join(".")}`);
			if (writes(action)) change();
			return { ok: true, value: "answer" };
		},
		async sync() {
			log.push("sync");
			await onSync?.();
			return none(status);
		},
		issues: async () => issues,
		notes: {
			all: async () => [],
			set: async () => undefined,
			delete: async () => undefined,
		},
		retry: async () => ({ ok: true, value: null }),
		discard: async () => undefined,
		onChange(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	};
	let trusted: number | null = NOW;
	const cache = memoryStore();
	const start = () =>
		startDrive({
			store,
			host: { timeZone: () => "UTC", now: () => NOW, warn: () => {} },
			cache,
			trustedNow: () => trusted,
			stamps: { key: () => "k", seed: async () => "s" },
			changed: () => {},
			after: async () => void log.push("after"),
		});
	return {
		log,
		change,
		cache,
		start,
		issues,
		is: (next: SyncResult["status"]) => {
			status = next;
		},
		during: (work: typeof onSync) => {
			onSync = work;
		},
		writes: (rule: typeof writes) => {
			writes = rule;
		},
		clock: (next: number | null) => {
			trusted = next;
		},
	};
}
const DUE = ["read recurring.list", "close budget.verdict"];
const action = (route: string): Action => ({
	key: "a",
	route: route.split("."),
	input: {},
	at: "2026-12-24T12:00:00.000Z",
	seed: "s",
});

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("a round", () => {
	it("does the due work first, then syncs, and says when it last did", async () => {
		const w = world();
		const drive = await w.start();
		expect(drive.status().lastSyncedAt).toBeNull();
		await drive.kick();
		expect(w.log).toEqual([...DUE, "sync", "after"]);
		expect(drive.status()).toEqual({
			sync: "ok",
			issues: 0,
			lastSyncedAt: "2026-12-24T12:00:00.000Z",
			clock: "ok",
		});
		// Kept for the next start.
		expect((await w.start()).status().lastSyncedAt).toBe(
			"2026-12-24T12:00:00.000Z",
		);
	});

	it("does the due work again after rows came in, sends what it made, and not again while nothing changed", async () => {
		const w = world();
		const drive = await w.start();
		await drive.kick();
		w.log.length = 0;
		await drive.kick();
		expect(w.log).toEqual(["sync", "after"]);

		w.log.length = 0;
		let first = true;
		w.during(async () => {
			if (first) w.change();
			first = false;
		});
		w.writes(({ job }) => job === "close");
		await drive.kick();
		expect(w.log).toEqual(["sync", ...DUE, "sync", "after"]);
	});

	it("does the due work on a new day", async () => {
		const w = world();
		const drive = await w.start();
		await drive.kick();
		w.log.length = 0;
		w.clock(NOW + 12 * 3_600_000);
		await drive.kick();
		expect(w.log.slice(0, 2)).toEqual(DUE);
	});

	it("never two at once: reasons during a round make one more after it", async () => {
		const w = world();
		const drive = await w.start();
		let running = 0;
		let most = 0;
		w.during(async () => {
			most = Math.max(most, ++running);
			await Promise.resolve();
			if (w.log.filter((x) => x === "sync").length === 1) {
				void drive.kick();
				void drive.kick();
				void drive.kick();
			}
			running--;
		});
		await drive.kick();
		expect(most).toBe(1);
		expect(w.log.filter((x) => x === "sync")).toHaveLength(2);
	});
});

describe("trying again", () => {
	const syncs = (w: ReturnType<typeof world>) =>
		w.log.filter((x) => x === "sync").length;

	it("waits longer after each failure and no longer than a quarter of an hour, and starts over once it worked", async () => {
		const w = world();
		w.is("offline");
		const drive = await w.start();
		await drive.kick();
		expect(drive.status().sync).toBe("offline");
		expect(syncs(w)).toBe(1);
		await vi.advanceTimersByTimeAsync(14_999);
		expect(syncs(w)).toBe(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(syncs(w)).toBe(2);
		await vi.advanceTimersByTimeAsync(29_999);
		expect(syncs(w)).toBe(2);
		await vi.advanceTimersByTimeAsync(1);
		expect(syncs(w)).toBe(3);
		await vi.advanceTimersByTimeAsync(6 * 3_600_000);
		const before = syncs(w);
		await vi.advanceTimersByTimeAsync(15 * 60_000);
		expect(syncs(w)).toBe(before + 1);

		w.is("ok");
		await drive.kick();
		const done = syncs(w);
		await vi.advanceTimersByTimeAsync(3_600_000);
		expect(syncs(w)).toBe(done);
		w.is("offline");
		await drive.kick();
		await vi.advanceTimersByTimeAsync(15_000);
		expect(syncs(w)).toBe(done + 2);
		await drive.close();
		await vi.advanceTimersByTimeAsync(3_600_000);
		expect(syncs(w)).toBe(done + 2);
	});

	it("asks again soon while the server's feed lags", async () => {
		const w = world();
		w.is("syncing");
		const drive = await w.start();
		await drive.kick();
		expect(drive.status().sync).toBe("syncing");
		w.is("ok");
		await vi.advanceTimersByTimeAsync(2000);
		expect(drive.status().sync).toBe("ok");
	});

	it("does not try a locked store again, and counts a round the disk broke as a failure", async () => {
		const w = world();
		w.is("locked");
		const drive = await w.start();
		await drive.kick();
		expect(drive.status().sync).toBe("locked");
		await vi.advanceTimersByTimeAsync(3_600_000);
		expect(syncs(w)).toBe(1);

		w.is("ok");
		w.during(async () => {
			throw new Error("disk full");
		});
		await drive.kick();
		expect(drive.status().sync).toBe("offline");
		w.during(undefined);
		await vi.advanceTimersByTimeAsync(15_000);
		expect(drive.status().sync).toBe("ok");
	});
});

describe("a clock that cannot be trusted", () => {
	it("posts and closes nothing, says so, and still syncs", async () => {
		const w = world();
		w.clock(null);
		const drive = await w.start();
		await drive.kick();
		expect(w.log).toEqual(["sync", "after"]);
		expect(drive.status()).toMatchObject({ sync: "ok", clock: "unsure" });
		await drive.forClient.read({ route: ["budget", "month"], input: {} });
		expect(w.log.at(-1)).toBe("read budget.month");

		w.clock(NOW);
		await drive.kick();
		expect(drive.status().clock).toBe("ok");
		expect(w.log).toContain("close budget.verdict");
	});
});

describe("what the app's client gets", () => {
	it("a write that was kept starts a round, one that changed nothing does not", async () => {
		const w = world();
		const drive = await w.start();
		await drive.kick();
		w.log.length = 0;
		await drive.forClient.write(action("expenses.create"));
		await vi.advanceTimersByTimeAsync(0);
		expect(w.log).toEqual(["write expenses.create"]);
		w.writes(({ job }) => !job);
		await drive.forClient.write(action("expenses.create"));
		await vi.advanceTimersByTimeAsync(0);
		expect(w.log).toContain("sync");
	});

	it("the budget month is read as work the server does on it, and any other read as a read", async () => {
		const w = world();
		const drive = await w.start();
		const read = (route: string) =>
			drive.forClient.read({ route: route.split("."), input: {} });
		expect(await read("budget.month")).toEqual({ ok: true, value: "answer" });
		await read("figures.glance");
		expect(w.log).toEqual(["close budget.month", "read figures.glance"]);
	});
});

it("closes after the round that runs, and starts none after", async () => {
	const w = world();
	const drive = await w.start();
	let end = () => {};
	w.during(() => new Promise((done) => (end = done)));
	void drive.kick();
	await vi.advanceTimersByTimeAsync(0);
	let closed = false;
	const closing = drive.close().then(() => {
		closed = true;
	});
	await vi.advanceTimersByTimeAsync(0);
	expect(closed).toBe(false);
	end();
	await closing;
	w.log.length = 0;
	await drive.kick();
	expect(w.log).toEqual([]);
});
