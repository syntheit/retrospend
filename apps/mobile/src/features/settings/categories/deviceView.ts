import { categoryTone } from "@retrospend/domain/category-tone";
import type { CategoryRow } from "@retrospend/engine";
import { useEffect, useState } from "react";
import type { AckedEntry, OutboxEntry } from "@/data/outbox";
import { subscribeEntryChanges } from "@/features/entry/events";
import type { CategoryDevice } from "./deviceCategories";
import type { Category, CategoryColor } from "./source";

// The categories the phone shows: the server's rows (a list read, or the last
// one kept) with this phone's own writes laid over them by the engine, so a
// queued create, rename, icon or count switch shows at once, offline included.
// The one owner for every screen that lists categories (the Categories list,
// the composers' catalog): `layOverDevice` decides, per row, whether the
// device's fields may be shown, and each screen maps the answer onto its own
// row type. The device's view is trusted only where it is still built on what
// the server's list shows; the list decides what only the server knows (how
// many expenses use a category) and the version a write is checked against:
// the highest the server is known to have said, never the device's
// placeholder.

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

const ofCategory = (id: string) => (e: OutboxEntry) =>
	e.entity === "categories" && e.targetId === id;

/** The version an acked entry's answer named, when it did. */
function ackVersion(entry: AckedEntry): number | null {
	const n = entry.ack.version === null ? Number.NaN : Number(entry.ack.version);
	return Number.isInteger(n) && n >= 0 ? n : null;
}

/** One category after the device's view is laid over the listed rows. */
export interface LaidOver<C> {
	id: string;
	/** The listed row; absent for a create only the phone holds. */
	listed: C | undefined;
	/** The device's row, present only where its fields may be shown. */
	device: CategoryRow | undefined;
	/** The highest version the server is known to have said (never the placeholder). */
	version: number;
}

/**
 * The listed categories with the device's view laid over them.
 * - A listed row shows the device's fields only while the phone holds a write
 *   for it (to send, parked, or acked and not pulled) AND the store's version
 *   is the list's or newer: the phone's write rests on the newest state the
 *   phone knows (a pull may have landed another device's change that a kept
 *   list has not seen). A list NEWER than the store (another device's change
 *   the phone has not pulled) shows the list's row as it is.
 * - The version is the highest the server is known to have said (the list, the
 *   store, an ack), so an edit never rests on a version a write of this phone
 *   has already moved on.
 * - A row the list lacks shows only while the phone holds its create (to send
 *   or parked; or acked and not pulled, with the ack's version). A row the
 *   server deleted never comes back from a stale store. A create whose name
 *   the device cannot read has nothing to show.
 */
export function layOverDevice<C extends { id: string; version: number }>(
	listed: readonly C[],
	view: DeviceView,
): LaidOver<C>[] {
	const overlay = new Map(view.overlay.map((r) => [r.id, r]));
	const mine = [...view.open, ...view.acked];
	const out = listed.map((row): LaidOver<C> => {
		const acks = view.acked
			.filter(ofCategory(row.id))
			.map(ackVersion)
			.filter((v): v is number => v !== null);
		const stored = view.stored.get(row.id);
		const version = Math.max(row.version, stored ?? -1, ...acks);
		const held = mine.some(ofCategory(row.id));
		const device = overlay.get(row.id);
		return {
			id: row.id,
			listed: row,
			device:
				// A row listed with no version (a catalog kept before it existed) is never trusted over.
				held &&
				device &&
				row.version >= 0 &&
				stored !== undefined &&
				stored >= row.version
					? device
					: undefined,
			version,
		};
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
		if (device?.name) out.push({ id, listed: undefined, device, version });
	}
	return out;
}

/** The categories sorted by name like the server's list. */
export const byName = <T extends { name: string }>(rows: T[]): T[] =>
	rows.sort((a, b) =>
		a.name.localeCompare(b.name, undefined, { sensitivity: "variant" }),
	);

/** A category as the Categories list shows it. */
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

/**
 * The listed categories with the device's view laid over them, as the
 * Categories list shows them. The server's expense count stays. Sorted by name.
 */
export function categoriesWithDevice(
	listed: readonly Category[],
	view: DeviceView,
): Category[] {
	return byName(
		layOverDevice(listed, view).map((row) =>
			row.device
				? shown(row.device, row.listed, row.version)
				: ({ ...row.listed, version: row.version } as Category),
		),
	);
}

/**
 * The phone's view of the categories in `listed` (the rows a screen shows),
 * read again on every change of the outbox (a write queued, sent, acked or
 * undone) and whenever `listed` is a new read. Null while there is no device,
 * nothing is listed yet, or the device cannot be read.
 */
export function useDeviceView(
	listed: readonly { id: string }[] | null,
	device: CategoryDevice | null,
): DeviceView | null {
	const [view, setView] = useState<DeviceView | null>(null);
	const [tick, setTick] = useState(0);
	const has = device !== null;
	useEffect(() => subscribeEntryChanges(() => setTick((n) => n + 1)), []);
	// biome-ignore lint/correctness/useExhaustiveDependencies: `tick` only says the outbox changed
	useEffect(() => {
		if (!has || !device || !listed) {
			setView(null);
			return;
		}
		let live = true;
		const { writes, outbox } = device;
		(async () => {
			const [overlay, snapshot] = await Promise.all([
				writes.overlayCategories(),
				outbox.snapshot(),
			]);
			const stored = new Map<string, number>();
			await Promise.all(
				listed.map(async ({ id }) => {
					const seen = await writes.storedCategory(id);
					if (seen) stored.set(id, seen.version);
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
	return view;
}
