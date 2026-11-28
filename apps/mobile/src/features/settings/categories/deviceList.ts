import { categoryTone } from "@retrospend/domain/category-tone";
import type { CategoryRow } from "@retrospend/engine";
import { useEffect, useMemo, useRef, useState } from "react";
import { subscribeEntryChanges } from "@/features/entry/events";
import type { CategoryDevice } from "./deviceCategories";
import type { Category, CategoryColor } from "./source";

// The Categories list under both switches: the listed rows (the server's read,
// or the last one kept) with this phone's own unsent and unacknowledged writes
// laid over them by the engine, so a queued create, rename, icon or count
// switch shows at once, offline included. The engine's row decides the fields
// (name, color, icon, count default); the list decides what only the server
// knows (how many expenses use it) and the version a write is checked against
// (the server's, never the device's placeholder).

/** A category as the list shows it: the listed row under the device's view of it. */
function shown(row: CategoryRow, listed: Category | undefined): Category {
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
		version: listed?.version ?? row.version,
	};
}

/**
 * The listed categories with the device's view laid over them: each category
 * the device holds takes the device's fields, one the list lacks (a create not
 * sent yet) is added with no expenses, and one only the list holds stays.
 * Sorted by name like the server's list.
 */
export function categoriesWithDevice(
	listed: readonly Category[],
	device: readonly CategoryRow[],
): Category[] {
	const byId = new Map(listed.map((c) => [c.id, c]));
	const seen = new Set<string>();
	const rows = device.map((row) => {
		seen.add(row.id);
		return shown(row, byId.get(row.id));
	});
	const rest = listed.filter((c) => !seen.has(c.id));
	return [...rows, ...rest].sort((a, b) =>
		a.name.localeCompare(b.name, undefined, { sensitivity: "variant" }),
	);
}

/**
 * The list the screen shows: the listed rows, with the device's view over them
 * while `device` is there (both switches on); `listed` as it is otherwise, or
 * while the device cannot be read. Read again when the list moves and on every
 * change of the outbox (a write queued, sent or undone).
 */
export function useDeviceCategories(
	listed: Category[] | null,
	device: CategoryDevice | null,
): Category[] | null {
	const [overlay, setOverlay] = useState<readonly CategoryRow[] | null>(null);
	const [tick, setTick] = useState(0);
	useEffect(() => subscribeEntryChanges(() => setTick((n) => n + 1)), []);
	// The device is made again on every render: only whether there is one counts.
	const latest = useRef(device);
	latest.current = device;
	const has = device !== null;
	// biome-ignore lint/correctness/useExhaustiveDependencies: `tick` only says the outbox changed
	useEffect(() => {
		const writes = latest.current?.writes;
		if (!has || !writes || !listed) {
			setOverlay(null);
			return;
		}
		let live = true;
		writes
			.overlayCategories()
			.then((rows) => {
				if (live) setOverlay(rows);
			})
			.catch(() => {
				if (live) setOverlay(null);
			});
		return () => {
			live = false;
		};
	}, [has, listed, tick]);
	return useMemo(
		() => (listed && overlay ? categoriesWithDevice(listed, overlay) : listed),
		[listed, overlay],
	);
}
