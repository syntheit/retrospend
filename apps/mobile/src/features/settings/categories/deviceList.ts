import { categoryTone } from "@retrospend/domain/category-tone";
import type { CategoryRow } from "@retrospend/engine";
import { useEffect, useMemo, useRef, useState } from "react";
import type { AckedEntry, OutboxEntry } from "@/data/outbox";
import { subscribeEntryChanges } from "@/features/entry/events";
import type { CategoryDevice } from "./deviceCategories";
import type { Category, CategoryColor } from "./source";

// The Categories list under both switches: the listed rows (the server's read,
// or the last one kept) with this phone's own writes laid over them by the
// engine, so a queued create, rename, icon or count switch shows at once,
// offline included. The device's view is trusted only where it is still
// built on what the list shows (see `categoriesWithDevice`); the list decides
// what only the server knows (how many expenses use it) and the version a
// write is checked against: the highest the server is known to have said,
// never the device's placeholder.

/** What the device holds, read together: the engine's overlay and pulled versions, and the phone's own category entries. */
export interface DeviceView {
	/** The pulled rows with the unsent and unpulled writes laid over them. */
	overlay: readonly CategoryRow[];
	/** The version each category has in the store as a pull left it (no overlay). */
	stored: ReadonlyMap<string, number>;
	/** Entries still to send or parked. */
	open: readonly OutboxEntry[];
	/** Entries the server took that no pull has shown yet. */
	acked: readonly AckedEntry[];
}

/** A category as the list shows it. */
function shown(
	row: CategoryRow,
	listed: Category | undefined,
	version: number,
): Category {
	const color = row.color as CategoryColor;
	return {
		id: row.id,
		// A row whose text the device cannot read keeps the listed name.
		name: row.name || (listed?.name ?? ""),
		color,
		icon: row.icon,
		kind: row.kind === "INCOME" ? "income" : "expense",
		tone: categoryTone(color),
		excludeByDefault: row.excludeByDefault,
		expenseCount: listed?.expenseCount ?? 0,
		version,
	};
}

const ofCategory = (id: string) => (e: OutboxEntry) =>
	e.entity === "categories" && e.targetId === id;

/** The version an acked entry's answer named, when it did. */
function ackVersion(entry: AckedEntry): number | null {
	const n = entry.ack.version === null ? Number.NaN : Number(entry.ack.version);
	return Number.isInteger(n) && n >= 0 ? n : null;
}

/**
 * The listed categories with the device's view laid over them.
 * - A listed row shows the device's name, color, icon and count default only
 *   while the phone holds a write for it (to send, parked, or acked and not
 *   pulled) AND the store's version equals the list's: both stand on the same
 *   state of the server. Another device's change (a newer list, a stale
 *   store) shows the list's row as it is.
 * - The version is the highest the server is known to have said (the list, the
 *   store, an ack), so an edit never rests on a version a write of this phone
 *   has already moved on.
 * - A row the list lacks shows only while the phone holds its create (to send
 *   or parked; or acked and not pulled, with the ack's version). A row the
 *   server deleted never comes back from a stale store.
 * The server's expense count stays. Sorted by name like the server's list.
 */
export function categoriesWithDevice(
	listed: readonly Category[],
	view: DeviceView,
): Category[] {
	const overlay = new Map(view.overlay.map((r) => [r.id, r]));
	const mine = [...view.open, ...view.acked];
	const rows = listed.map((row): Category => {
		const acks = view.acked
			.filter(ofCategory(row.id))
			.map(ackVersion)
			.filter((v): v is number => v !== null);
		const stored = view.stored.get(row.id);
		const version = Math.max(row.version, stored ?? -1, ...acks);
		const held = mine.some(ofCategory(row.id));
		const device = overlay.get(row.id);
		return held && device && stored === row.version
			? shown(device, row, version)
			: { ...row, version };
	});
	const known = new Set(listed.map((c) => c.id));
	const made = new Map<string, number>();
	for (const e of mine.filter(
		(e) => e.entity === "categories" && e.kind === "create",
	)) {
		if (known.has(e.targetId)) continue;
		const acked = "ack" in e ? ackVersion(e as AckedEntry) : null;
		made.set(e.targetId, acked ?? made.get(e.targetId) ?? 0);
	}
	for (const [id, version] of made) {
		const device = overlay.get(id);
		// A create whose name the device cannot read has nothing to show.
		if (device?.name) rows.push(shown(device, undefined, version));
	}
	return rows.sort((a, b) =>
		a.name.localeCompare(b.name, undefined, { sensitivity: "variant" }),
	);
}

/**
 * The list the screen shows: the listed rows, with the device's view over them
 * while `device` is there (both switches on); `listed` as it is otherwise, or
 * while the device cannot be read. Read again when the list moves and on every
 * change of the outbox (a write queued, sent, acked or undone), and the list
 * itself is asked for again then, so an ack's new version arrives with it.
 */
export function useDeviceCategories(
	listed: Category[] | null,
	device: CategoryDevice | null,
	reload: () => Promise<void>,
): Category[] | null {
	const [view, setView] = useState<DeviceView | null>(null);
	const [tick, setTick] = useState(0);
	const latest = useRef({ device, reload });
	latest.current = { device, reload };
	const has = device !== null;
	useEffect(
		() =>
			subscribeEntryChanges(() => {
				setTick((n) => n + 1);
				if (latest.current.device) void latest.current.reload();
			}),
		[],
	);
	// biome-ignore lint/correctness/useExhaustiveDependencies: `tick` only says the outbox changed
	useEffect(() => {
		const current = latest.current.device;
		if (!has || !current || !listed) {
			setView(null);
			return;
		}
		let live = true;
		const { writes, outbox } = current;
		(async () => {
			const [overlay, snapshot] = await Promise.all([
				writes.overlayCategories(),
				outbox.snapshot(),
			]);
			const stored = new Map<string, number>();
			await Promise.all(
				listed.map(async (c) => {
					const seen = await writes.storedCategory(c.id);
					if (seen) stored.set(c.id, seen.version);
				}),
			);
			const ofCategories = <E extends OutboxEntry>(list: E[]) =>
				list.filter((e) => e.entity === "categories");
			if (live)
				setView({
					overlay: overlay ?? [],
					stored,
					open: ofCategories(snapshot.open),
					acked: ofCategories(snapshot.acked),
				});
		})().catch(() => {
			if (live) setView(null);
		});
		return () => {
			live = false;
		};
	}, [has, listed, tick]);
	return useMemo(
		() => (listed && view ? categoriesWithDevice(listed, view) : listed),
		[listed, view],
	);
}
