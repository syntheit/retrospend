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
const NEXT_YEAR = "2027-01-24T00:00:00.000Z";
const none = (status: SyncResult["status"]): SyncResult => ({
	pulled: 0,
	sent: 0,
	issues: 0,
	status,
});

/** A store that says what it was asked; `rows` changes when a write is told to. */
function world() {
	const log: string[] = [];
	const jobs: Action[] = [];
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
			if (route[1] === "projects") return { ok: true, value: { projects } };
			return { ok: true, value: { items, nextCursor: null } };
		},
		async write(action): Promise<Outcome> {
			log.push(`${action.job ?? "write"} ${action.route.join(".")}`);
			if (action.job) jobs.push(action);
			if (action.route.join(".") === refused)
				return { ok: false, error: { code: "internal", status: 500 } };
			if (writes(action)) change();
			if (action.job === "post") {
				items = items.map((i) => ({ ...i, dueAt: NEXT_YEAR }));
				return { ok: true, value: { confirmed: { nextDueAt: NEXT_YEAR } } };
			}
			return { ok: true, value: "answer" };
		},
		answerTo: async () => null,
		async sync() {
			log.push("sync");
			await onSync?.();
			const ratesWait = waiting-- > 0;
			return {
				...none(status),
				...(other && { otherPeriod: true as const }),
				...(ratesWait && { ratesWait }),
			};
		},
		issues: async () => issues,
		notes: {
			all: async () => [],
			set: async () => undefined,
			delete: async () => undefined,
		},
		retry: async () => ({ ok: true, value: null }),
		preview: async () => ({ ok: true, value: null }),
		isPartial: async () => partial,
		isUnread: async () => partial,
		unreadCategoryOf: async () => null,
		isUnsure: async () => false,
		report: async () => undefined,
		period: {} as ProtectedStore["period"],
		discard: async () => "done",
		onChange(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	};
	let refused: string | null = null;
	let partial = false;
	let server: number | null = NOW;
	let phone = NOW;
	let after = async () => {};
	let startOver = async () => false;
	let other = false;
	let waiting = 0;
	let items: object[] = [];
	let projects: object[] = [];
	const notes = memoryStore();
	const start = () =>
		startDrive({
			store,
			host: { timeZone: () => "UTC", now: () => phone, warn: () => {} },
			notes,
			serverNow: () => server,
			stamps: { key: () => "k", seed: async () => "s" },
			changed: () => {},
			startOver: () => startOver(),
			isGone: (error) => (error as Error).name === "AccountGone",
			async after() {
				log.push("after");
				await after();
			},
		});
	return {
		store,
		log,
		jobs,
		change,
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
		server: (next: number | null) => {
			server = next;
		},
		/** Whether a record cannot be read. */
		partial: (next: boolean) => {
			partial = next;
		},
		/** The phone's own clock. */
		phone: (next: number) => {
			phone = next;
		},
		/** The server has the vault of a later period; `proven`: with a receipt that fits. */
		otherPeriod: (proven: boolean) => {
			status = "syncing";
			other = true;
			startOver = async () => {
				log.push("start over");
				if (proven) {
					other = false;
					status = "ok";
				}
				return proven;
			};
		},
		/** The next syncs end before the new rates could be used. */
		ratesWait: (syncs: number) => {
			waiting = syncs;
		},
		after: (work: typeof after) => {
			after = work;
		},
		items: (next: object[]) => {
			items = next;
		},
		/** A route whose writes are refused. */
		refuses: (route: string | null) => {
			refused = route;
		},
		/** The projects the person is on, and where each counts. */
		projects: (next: object[]) => {
			projects = next;
		},
	};
}
const DUE = [
	"read recurring.list",
	"read phone.projects",
	"close budget.verdict",
];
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
	it("pulls first, then does the due work, and says when it last synced", async () => {
		const w = world();
		const drive = await w.start();
		expect(drive.status().lastSyncedAt).toBeNull();
		await drive.kick();
		expect(w.log).toEqual(["sync", ...DUE, "after"]);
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
		w.server(NOW + 12 * 3_600_000);
		w.phone(NOW + 12 * 3_600_000);
		await drive.kick();
		expect(w.log).toEqual(["sync", ...DUE, "after"]);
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

describe("due work", () => {
	const auto = (dueAt: string) => ({
		id: "t",
		dueAt,
		autoPay: true,
		paused: false,
		amountMode: "fixed",
	});
	const posts = (w: ReturnType<typeof world>) =>
		w.log.filter((x) => x.startsWith("post")).length;

	it("waits while the pull does not go through", async () => {
		const w = world();
		w.items([auto("2026-12-01T00:00:00.000Z")]);
		for (const status of ["offline", "syncing", "locked"] as const) {
			w.is(status);
			const drive = await w.start();
			await drive.kick();
			await drive.close();
		}
		expect(w.log.filter((x) => x !== "sync" && x !== "after")).toEqual([]);
	});

	it("keeps where a project counted that the person is off now, once and before the months close", async () => {
		const w = world();
		const on = (projectId: string, budgetEnvelopeId: string) => ({
			projectId,
			budgetRouting: "ENVELOPE",
			budgetEnvelopeId,
		});
		const kept = () =>
			w.jobs
				.filter(({ route }) => route[1] === "keepProjects")
				.map(({ input }) => input);
		w.projects([on("trip", "a"), on("home", "b")]);
		const first = await w.start();
		await first.kick();
		await first.close();
		expect(kept()).toEqual([]);

		// The app starts again: what it saw last is on its disk.
		w.projects([on("home", "b")]);
		const drive = await w.start();
		w.log.length = 0;
		// It is not stored yet: tried again with the next rows.
		w.refuses("phone.keepProjects");
		await drive.kick();
		w.refuses(null);
		w.change();
		w.log.length = 0;
		await drive.kick();
		expect(w.log).toEqual([
			"sync",
			"read recurring.list",
			"read phone.projects",
			"close phone.keepProjects",
			"close budget.verdict",
			"after",
		]);
		w.change();
		await drive.kick();
		expect(kept()).toEqual([
			{ projects: [on("trip", "a")] },
			{ projects: [on("trip", "a")] },
		]);
	});

	it("looks at no project while a record cannot be read", async () => {
		const w = world();
		w.partial(true);
		const drive = await w.start();
		await drive.kick();
		expect(w.log).toEqual(["sync", "read recurring.list", "after"]);
	});

	it("waits while the new rates do, and goes again soon by itself", async () => {
		const w = world();
		w.items([auto("2026-12-01T00:00:00.000Z")]);
		w.ratesWait(2);
		const drive = await w.start();
		await drive.kick();
		expect(w.log).toEqual(["sync", "after"]);
		expect(drive.status().sync).toBe("syncing");
		await vi.advanceTimersByTimeAsync(2000);
		expect(posts(w)).toBe(0);
		await vi.advanceTimersByTimeAsync(4000);
		expect(posts(w)).toBe(1);
		expect(drive.status().sync).toBe("ok");
	});

	describe("while the rates keep waiting", () => {
		const MINUTE = 60_000;
		const syncs = (w: ReturnType<typeof world>) =>
			w.log.filter((x) => x === "sync").length;
		async function stuck() {
			const w = world();
			w.items([auto("2026-12-01T00:00:00.000Z")]);
			w.ratesWait(10_000);
			return { w, drive: await w.start() };
		}

		it("asks less and less often, up to once a minute, and books nothing for as long as it takes", async () => {
			const { w, drive } = await stuck();
			await drive.kick();
			const at = [2, 4, 8, 16, 32, 60, 60];
			for (const [i, seconds] of at.entries()) {
				await vi.advanceTimersByTimeAsync(seconds * 1000 - 1);
				expect(syncs(w)).toBe(i + 1);
				await vi.advanceTimersByTimeAsync(1);
				expect(syncs(w)).toBe(i + 2);
			}
			await vi.advanceTimersByTimeAsync(MINUTE * 60);
			expect(syncs(w)).toBeLessThan(70);
			expect(posts(w)).toBe(0);

			w.ratesWait(0);
			await vi.advanceTimersByTimeAsync(MINUTE);
			expect(posts(w)).toBe(1);
			expect(drive.status().sync).toBe("ok");
			// Good again: the next wait starts small.
			w.ratesWait(1);
			await drive.kick();
			const before = syncs(w);
			await vi.advanceTimersByTimeAsync(2000);
			expect(syncs(w)).toBe(before + 1);
		});

		it("says that it syncs for three rounds, and then when it last did", async () => {
			const { w, drive } = await stuck();
			w.ratesWait(0);
			await drive.kick();
			const LAST = drive.status().lastSyncedAt;
			expect(LAST).not.toBeNull();
			w.ratesWait(10_000);
			vi.setSystemTime(Date.now() + 60_000);
			await drive.kick();
			await vi.advanceTimersByTimeAsync(2000);
			expect(drive.status().sync).toBe("syncing");
			await vi.advanceTimersByTimeAsync(4000);
			// The server answers, so it is not offline: the page says when it last was in.
			expect(drive.status()).toMatchObject({ sync: "ok", lastSyncedAt: LAST });
			const seen = new Set<string>();
			w.during(async () => void seen.add(drive.status().sync));
			for (let i = 0; i < 60; i++) {
				await vi.advanceTimersByTimeAsync(5000);
				seen.add(drive.status().sync);
			}
			expect([...seen]).toEqual(["ok"]);
		});

		it("leaves the screen to an issue that holds it up", async () => {
			const { w, drive } = await stuck();
			w.issues.push({ id: "i", kind: "altered" });
			await drive.kick();
			await vi.advanceTimersByTimeAsync(6000);
			expect(drive.status()).toMatchObject({ sync: "ok", issues: 1 });
			expect(posts(w)).toBe(0);
		});

		it("starts over at once when the app comes to the front or the network returns, and rests in the background", async () => {
			const { w, drive } = await stuck();
			await drive.kick();
			await vi.advanceTimersByTimeAsync(MINUTE * 5);
			drive.rest();
			const resting = syncs(w);
			await vi.advanceTimersByTimeAsync(MINUTE * 60);
			expect(syncs(w)).toBe(resting);

			await drive.wake();
			expect(syncs(w)).toBe(resting + 1);
			expect(drive.status().sync).toBe("syncing");
			await vi.advanceTimersByTimeAsync(2000);
			expect(syncs(w)).toBe(resting + 2);
		});
	});

	describe("in the background", () => {
		it("a round that was still running starts no other", async () => {
			const w = world();
			w.ratesWait(10);
			const drive = await w.start();
			w.during(async () => drive.rest());
			await drive.kick();
			w.log.length = 0;
			await vi.advanceTimersByTimeAsync(3_600_000);
			expect(w.log).toEqual([]);
		});

		it("nothing is watched for its time, also after a change", async () => {
			const w = world();
			w.items([auto("2026-12-24T12:00:30.000Z")]);
			const drive = await w.start();
			await drive.kick();
			drive.rest();
			w.log.length = 0;
			w.change();
			await vi.advanceTimersByTimeAsync(3_600_000);
			expect(posts(w)).toBe(0);
			expect(w.log).not.toContain("sync");
			w.server(NOW + 3_600_000);
			w.phone(NOW + 3_600_000);
			await drive.wake();
			expect(posts(w)).toBe(1);
		});
	});

	it("goes again also when the rates wait after what was due is sent", async () => {
		const w = world();
		w.items([auto("2026-12-01T00:00:00.000Z")]);
		w.writes(({ job }) => job === "post");
		const drive = await w.start();
		w.during(async () => {
			if (posts(w) === 1) w.ratesWait(1);
		});
		await drive.kick();
		w.during(undefined);
		const syncs = () => w.log.filter((x) => x === "sync").length;
		const before = syncs();
		expect(drive.status().sync).toBe("syncing");
		await vi.advanceTimersByTimeAsync(2000);
		expect(syncs()).toBeGreaterThan(before);
		expect(drive.status().sync).toBe("ok");
	});

	it("goes by the server's time, whatever the phone's clock says, and never later than that clock", async () => {
		const w = world();
		w.items([auto("2026-12-24T20:00:00.000Z")]);
		w.phone(NOW + 20 * 3_600_000);
		const drive = await w.start();
		await drive.kick();
		expect(posts(w)).toBe(0);
		// A server that names a later time than it is.
		w.phone(NOW);
		w.server(NOW + 40 * 24 * 3_600_000);
		w.change();
		await drive.kick();
		expect(posts(w)).toBe(0);
	});

	it("happens later the same day too, when an item falls due while the app is open", async () => {
		const w = world();
		w.items([auto("2026-12-24T13:00:00.000Z")]);
		const drive = await w.start();
		await drive.kick();
		await vi.advanceTimersByTimeAsync(58 * 60_000);
		expect(posts(w)).toBe(0);
		w.log.length = 0;
		w.server(NOW + 62 * 60_000);
		w.phone(NOW + 62 * 60_000);
		await vi.advanceTimersByTimeAsync(3 * 60_000);
		expect(posts(w)).toBe(1);
		expect(w.log[0]).toBe("sync");
		await drive.close();
	});
});

it("a reminder that fails leaves a good sync a good sync", async () => {
	const w = world();
	w.after(async () => {
		throw new Error("no preferences");
	});
	const drive = await w.start();
	await drive.kick();
	expect(drive.status().sync).toBe("ok");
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

	it("says that the account is full, and asks as seldom as without a connection", async () => {
		const w = world();
		w.is("full");
		const drive = await w.start();
		await drive.kick();
		expect(drive.status().sync).toBe("full");
		await vi.advanceTimersByTimeAsync(14_999);
		expect(syncs(w)).toBe(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(syncs(w)).toBe(2);
		await vi.advanceTimersByTimeAsync(29_999);
		expect(syncs(w)).toBe(2);
		expect(w.jobs).toEqual([]);
		w.is("ok");
		await vi.advanceTimersByTimeAsync(1);
		expect(drive.status().sync).toBe("ok");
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

it("a server that names no time: nothing is posted or closed, the status says so, and it still syncs", async () => {
	const w = world();
	w.server(null);
	const drive = await w.start();
	await drive.kick();
	expect(w.log).toEqual(["sync", "after"]);
	expect(drive.status()).toMatchObject({ sync: "ok", clock: "unsure" });
	await drive.forClient.read({ route: ["budget", "month"], input: {} });
	expect(w.log.at(-1)).toBe("read budget.month");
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

	it("a foreign value written offline is frozen at once, as of the last pull, so no month closes on it", async () => {
		const w = world();
		const drive = await w.start();
		await drive.kick();
		w.is("offline");
		w.phone(NOW + 10 * 24 * 3_600_000);
		w.writes(({ job }) => !job);
		await drive.forClient.write(action("expenses.create"));
		expect(w.jobs.at(-1)).toMatchObject({
			job: "close",
			route: ["budget", "verdict"],
			input: { month: 202701 },
			at: "2026-12-24T12:00:00.000Z",
		});
	});

	it("the budget month is read as work the server does on it until the month of the last pull is over, and any other read as a read", async () => {
		const w = world();
		const drive = await w.start();
		await drive.kick();
		w.log.length = 0;
		const read = (route: string) =>
			drive.forClient.read({ route: route.split("."), input: {} });
		expect(await read("budget.month")).toEqual({ ok: true, value: "answer" });
		await read("figures.glance");
		expect(w.log).toEqual(["close budget.month", "read figures.glance"]);
		w.phone(NOW + 10 * 24 * 3_600_000);
		await read("budget.month");
		expect(w.log.at(-1)).toBe("read budget.month");
	});
});

it("the budget month is only read while a record cannot be: what is shown without it is not kept", async () => {
	const w = world();
	const drive = await w.start();
	await drive.kick();
	const read = () =>
		drive.forClient.read({ route: ["budget", "month"], input: {} });
	w.partial(true);
	await read();
	expect(w.log.at(-1)).toBe("read budget.month");
	w.partial(false);
	await read();
	expect(w.log.at(-1)).toBe("close budget.month");
});

it("a page that reads again at every change starts no sync, while a record cannot be read", async () => {
	const w = world();
	w.partial(true);
	// A head nobody can read: every sync reports a change (device-sync, sync.ts).
	w.during(async () => w.change());
	const drive = await w.start();
	// The page reads one thing after another, as the debt payoff budget does.
	const read = async () => {
		for (const route of ["budget.month", "budget.payoffProjection"])
			await drive.forClient.read({ route: route.split("."), input: {} });
	};
	let reloads = 0;
	w.store.onChange(() => {
		reloads++;
		if (reloads < 20) void read();
	});
	await drive.kick();
	await vi.advanceTimersByTimeAsync(30_000);
	expect(w.log.filter((line) => line === "sync")).toHaveLength(1);
	expect(reloads).toBe(1);
	await drive.close();
});

it("goes on with the vault of a later period only when the server proves that this one ended", async () => {
	const w = world();
	w.otherPeriod(false);
	const held = await w.start();
	await held.kick();
	expect(w.log).toEqual(["sync", "start over", "after"]);
	expect(held.status().sync).toBe("locked");
	await vi.advanceTimersByTimeAsync(3_600_000);
	expect(w.log).toHaveLength(3);
	await held.close();

	w.log.length = 0;
	w.otherPeriod(true);
	const drive = await w.start();
	await drive.kick();
	expect(w.log).toEqual(["sync", "start over", "sync", ...DUE, "after"]);
	expect(drive.status().sync).toBe("ok");
});

it("ends for good when the account left the phone under it: nothing is tried again", async () => {
	const w = world();
	const drive = await w.start();
	w.during(async () => {
		throw Object.assign(new Error("gone"), { name: "AccountGone" });
	});
	await drive.kick();
	w.during(undefined);
	w.log.length = 0;
	await vi.advanceTimersByTimeAsync(24 * 3_600_000);
	await drive.kick();
	expect(w.log).toEqual([]);
	expect(drive.status().sync).toBe("locked");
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
