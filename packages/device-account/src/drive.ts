// Keeps one open store current: does the work that is due, sends and pulls,
// and tries again when the server could not be reached. One round at a time: a
// reason to go again during a round makes one more round after it.

import type {
	CacheStore,
	Host,
	ProtectedStore,
	SyncResult,
} from "@retrospend/device-sync/types";
import { dayKey } from "@retrospend/domain/time-zone";
import { doDueWork, jobAction, type Stamps } from "./due-work";

/** After no answer. Doubles each time. */
const FIRST_WAIT_MS = 15_000;
/** While the feed lags or another opener of the store syncs, which passes in seconds. */
const LAG_WAIT_MS = 2000;
const LONGEST_WAIT_MS = 15 * 60_000;
const SYNCED = "host:synced";

export interface SyncStatus {
	sync: "ok" | "syncing" | "offline" | "locked";
	issues: number;
	lastSyncedAt: string | null;
	/** `unsure`: the phone's clock cannot be trusted, so nothing due is posted or closed until the server answers. */
	clock: "ok" | "unsure";
}

export interface DriveParts {
	store: ProtectedStore;
	host: Pick<Host, "timeZone" | "now" | "warn">;
	cache: CacheStore;
	/** The time due work may run at (server-clock.ts), or null. */
	trustedNow(): number | null;
	stamps: Stamps;
	/** The status, or what a screen shows, may have changed. */
	changed(): void;
	/** After a round: what follows from newer rows (reminders). */
	after(): Promise<void>;
}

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
	let changes = 0;
	const off = store.onChange(() => {
		stale = true;
		changes++;
	});

	/** Before the first figure shows, after new rows and on a new day. */
	async function dueWork(): Promise<void> {
		const now = parts.trustedNow();
		set({ clock: now === null ? "unsure" : "ok" });
		if (now === null) return;
		const day = dayKey(new Date(now), host.timeZone());
		if (!stale && day === workedOn) return;
		await doDueWork(store, now, stamps);
		stale = false;
		workedOn = day;
	}

	async function round(): Promise<SyncResult["status"]> {
		set({ sync: "syncing" });
		await dueWork();
		let result = await store.sync();
		if (result.status === "ok" && !closed) {
			// What came in may be due, or close another month.
			const before = changes;
			await dueWork();
			if (changes !== before) result = await store.sync();
		}
		const issues = (await store.issues()).length;
		if (result.status !== "ok") {
			set({ sync: result.status, issues });
			return result.status;
		}
		const at = new Date(host.now()).toISOString();
		await cache.commit([[SYNCED, at]]);
		set({ sync: "ok", issues, lastSyncedAt: at });
		return "ok";
	}

	let running: Promise<void> | null = null;
	let again = false;
	let failures = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;

	async function rounds(): Promise<void> {
		do {
			again = false;
			let end: SyncResult["status"] = "offline";
			try {
				end = await round();
				if (!closed) await parts.after();
			} catch (error) {
				host.warn("A sync round failed", (error as Error | null)?.name);
				set({ sync: "offline" });
			}
			// A locked store is opened by its keys, not by trying again.
			const retry = end === "offline" || end === "syncing";
			failures = retry ? failures + 1 : 0;
			if (retry && !closed && !again)
				timer = setTimeout(
					kick,
					Math.min(
						(end === "syncing" ? LAG_WAIT_MS : FIRST_WAIT_MS) *
							2 ** (failures - 1),
						LONGEST_WAIT_MS,
					),
				);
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
			if (changes !== before) void kick();
			return outcome;
		},
		/**
		 * On the server this read also notes that the budget was opened and keeps
		 * the shares' default categories, so it runs as a job here: one that
		 * changes nothing is not kept.
		 */
		async read(call) {
			const now = parts.trustedNow();
			if (call.route.join(".") !== "budget.month" || now === null)
				return store.read(call);
			return forClient.write(
				await jobAction("close", call.route, call.input ?? {}, now, stamps),
			);
		},
	};

	return {
		forClient,
		dueWork,
		kick,
		status: () => status,
		/** After a decision about an issue. */
		async recount(): Promise<void> {
			set({ issues: (await store.issues()).length });
			void kick();
		},
		/** Resolves once nothing runs any more. */
		async close(): Promise<void> {
			closed = true;
			clearTimeout(timer);
			off();
			await running;
		},
	};
}
