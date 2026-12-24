// Keeps one open store current: pulls, does the work that is due, sends it, and
// tries again when the server could not be reached. One round at a time: a
// reason to go again during a round makes one more round after it.
//
// Due work only ever follows a pull that just went through. Before one, the
// rates here may be from before a break, and only the server's answers say what
// time it is: the phone's clock may be wrong or moved.

import type {
	CacheStore,
	Host,
	ProtectedStore,
	SyncResult,
} from "@retrospend/device-sync/types";
import { dayKey } from "@retrospend/domain/time-zone";
import {
	doDueWork,
	freezeShown,
	isSameMonth,
	jobAction,
	type Stamps,
} from "./due-work";

/** After no answer. Doubles each time. */
const FIRST_WAIT_MS = 15_000;
/** While the feed lags, another opener of the store syncs or new rates wait, which passes in seconds. */
const LAG_WAIT_MS = 2000;
const LONGEST_WAIT_MS = 15 * 60_000;
/** For rates, since everything that is due waits for them. */
const LONGEST_RATES_WAIT_MS = 60_000;
/** After so many rounds in a row that did not get there, nobody should be told that it syncs. */
const PATIENCE = 3;
/** How often an open store looks whether something fell due. */
const WATCH_EVERY_MS = 60_000;
const SYNCED = "host:synced";
/** The server's time at the last pull that went through. */
const AS_OF = "host:asOf";

export interface SyncStatus {
	sync: "ok" | "syncing" | "offline" | "locked";
	issues: number;
	lastSyncedAt: string | null;
	/** `unsure`: the server's answers name no time, so nothing due is posted or closed. */
	clock: "ok" | "unsure";
}

export interface DriveParts {
	store: ProtectedStore;
	host: Pick<Host, "timeZone" | "now" | "warn">;
	cache: CacheStore;
	/** The server's time as its latest answer told it (server-clock.ts). */
	serverNow(): number | null;
	stamps: Stamps;
	/** The status, or what a screen shows, may have changed. */
	changed(): void;
	/**
	 * The server has the vault of another period. Goes on with that one if it
	 * proves that this phone's ended on purpose; answers whether it did.
	 */
	startOver(): Promise<boolean>;
	/** Whether an error says that the store is gone for good: this drive is over then, and nothing it was doing was saved. */
	isGone(error: unknown): boolean;
	/** After a round: what follows from newer rows (reminders). */
	after(): Promise<void>;
}

/** How a round ended. `rates`: everything is in but the newer rates. */
type RoundEnd = SyncResult["status"] | "rates";

/**
 * Whether newer rates are there and could not be used yet, because something
 * was written while they were fetched. What is due would be booked at the old
 * ones. The field is device-sync's; without it nothing is known to wait.
 */
const ratesWait = (result: SyncResult & { ratesWait?: boolean }): boolean =>
	result.ratesWait === true;

export type Drive = Awaited<ReturnType<typeof startDrive>>;

export async function startDrive(parts: DriveParts) {
	const { store, host, cache, stamps } = parts;
	let status: SyncStatus = {
		sync: "syncing",
		issues: (await store.issues()).length,
		lastSyncedAt: (await cache.entries(SYNCED))[0]?.[1] ?? null,
		clock: "ok",
	};
	const set = (next: Partial<SyncStatus>) => {
		status = { ...status, ...next };
		parts.changed();
	};

	let closed = false;
	/** Rows changed since the due work last ran, or it has not run yet. */
	let stale = true;
	let workedOn = "";
	/** When the next item is due. */
	let nextDue = Number.POSITIVE_INFINITY;
	const kept = Number((await cache.entries(AS_OF))[0]?.[1]);
	let asOf: number | null = kept || null;
	/** Runs on while the app is open whatever is done to the phone's clock. */
	let asOfTick = performance.now();
	let changes = 0;
	const off = store.onChange(() => {
		stale = true;
		changes++;
	});

	const isDue = (now: number) =>
		stale ||
		now >= nextDue ||
		dayKey(new Date(now), host.timeZone()) !== workedOn;

	/** Right after a pull: when rows changed, an item fell due or a day began. */
	async function dueWork(): Promise<void> {
		const server = parts.serverNow();
		set({ clock: server === null ? "unsure" : "ok" });
		if (server === null) return;
		// Never later than the phone's own clock because a server says so.
		const now = Math.min(server, host.now());
		asOf = now;
		asOfTick = performance.now();
		await cache.commit([[AS_OF, String(now)]]);
		if (!isDue(now)) return;
		nextDue = await doDueWork(store, now, stamps);
		stale = false;
		workedOn = dayKey(new Date(now), host.timeZone());
	}

	/** Not there yet: what the screen says about it. An open issue may be what holds it up, and is shown as such. */
	const unfinished = (issues: number): SyncStatus["sync"] => {
		if (late + 1 < PATIENCE) return "syncing";
		return issues > 0 ? "ok" : "offline";
	};

	async function round(): Promise<RoundEnd> {
		if (late < PATIENCE) set({ sync: "syncing" });
		let result = await store.sync();
		if (result.otherPeriod && !closed) {
			// Without the proof nothing here may follow it: held, like after a new
			// key set, until something changes.
			result = (await parts.startOver())
				? await store.sync()
				: { ...result, status: "locked" };
		}
		if (result.status === "ok" && !ratesWait(result) && !closed) {
			const before = changes;
			await dueWork();
			if (changes !== before) result = await store.sync();
		}
		const issues = (await store.issues()).length;
		if (result.status === "syncing") {
			set({ sync: unfinished(issues), issues });
			return "syncing";
		}
		if (result.status !== "ok") {
			set({ sync: result.status, issues });
			return result.status;
		}
		// Everything else is in; the next round, in a moment, does what is due.
		if (ratesWait(result)) {
			set({ sync: unfinished(issues), issues });
			return "rates";
		}
		const at = new Date(host.now()).toISOString();
		await cache.commit([[SYNCED, at]]);
		set({ sync: "ok", issues, lastSyncedAt: at });
		return "ok";
	}

	let running: Promise<void> | null = null;
	let again = false;
	/** Rounds in a row without a connection, and ones that did not get there. */
	let failures = 0;
	let late = 0;
	/** How the last round ended. */
	let ended: RoundEnd | null = null;
	/** The app is not in front: a round that ends starts no other. */
	let resting = false;
	let timer: ReturnType<typeof setTimeout> | undefined;

	function waitAfter(end: RoundEnd): number | null {
		if (end === "offline")
			return Math.min(FIRST_WAIT_MS * 2 ** (failures - 1), LONGEST_WAIT_MS);
		if (end !== "syncing" && end !== "rates") return null;
		const longest = end === "rates" ? LONGEST_RATES_WAIT_MS : LONGEST_WAIT_MS;
		return Math.min(LAG_WAIT_MS * 2 ** (late - 1), longest);
	}

	async function rounds(): Promise<void> {
		do {
			again = false;
			ended = "offline";
			try {
				ended = await round();
				if (!closed)
					await parts
						.after()
						.catch((error: Error | null) =>
							host.warn("The work after a sync failed", error?.name),
						);
			} catch (error) {
				if (parts.isGone(error)) {
					end();
					set({ sync: "locked" });
					return;
				}
				host.warn("A sync round failed", (error as Error | null)?.name);
				set({ sync: "offline" });
			}
			// A locked store is opened by its keys, not by trying again.
			failures = ended === "offline" ? failures + 1 : 0;
			late = ended === "syncing" || ended === "rates" ? late + 1 : 0;
			const wait = waitAfter(ended);
			if (wait !== null && !closed && !again && !resting)
				timer = setTimeout(kick, wait);
		} while (again && !closed);
	}

	/** There is a reason to sync: resolves when a round that began after it has ended. */
	function kick(): Promise<void> {
		clearTimeout(timer);
		if (closed) return Promise.resolve();
		if (running) again = true;
		else
			running = rounds().finally(() => {
				running = null;
			});
		return running as Promise<void>;
	}

	/** What the app's client gets: a write that was kept is followed by a round. */
	const forClient: ProtectedStore = {
		...store,
		async write(action) {
			const before = changes;
			const outcome = await store.write(action);
			if (changes === before) return outcome;
			// What the screen shows of it from here on is what stays.
			if (asOf !== null)
				await freezeShown(
					store,
					{ asOf, now: host.now(), zone: host.timeZone() },
					stamps,
				);
			void kick();
			return outcome;
		},
		/**
		 * On the server this read also notes that the budget was opened and keeps
		 * the shares' default categories, so it runs as a job here: one that
		 * changes nothing is not kept. Not once the month of the last pull is
		 * over: it would close that month before what the server knows came in.
		 */
		async read(call) {
			const now = host.now();
			const zone = host.timeZone();
			if (
				call.route.join(".") !== "budget.month" ||
				asOf === null ||
				!isSameMonth(asOf, now, zone)
			)
				return store.read(call);
			const before = changes;
			const outcome = await store.write(
				await jobAction("close", call.route, call.input ?? {}, now, stamps),
			);
			if (changes !== before) void kick();
			return outcome;
		},
	};

	function end(): void {
		closed = true;
		clearTimeout(timer);
		clearInterval(watch);
		off();
	}

	const watch = setInterval(() => {
		if (asOf === null || ended !== "ok" || resting) return;
		if (isDue(asOf + performance.now() - asOfTick)) void kick();
	}, WATCH_EVERY_MS);

	return {
		forClient,
		kick,
		/** The app came to the front, or the network returned: at once, and without the patience of before. */
		wake(): Promise<void> {
			failures = 0;
			late = 0;
			resting = false;
			return kick();
		},
		/** The app is not in front any more: no round starts by itself. */
		rest(): void {
			resting = true;
			clearTimeout(timer);
		},
		status: () => status,
		/** After a decision about an issue. */
		async recount(): Promise<void> {
			set({ issues: (await store.issues()).length });
			void kick();
		},
		/** Resolves once nothing runs any more. */
		async close(): Promise<void> {
			end();
			await running;
		},
	};
}
