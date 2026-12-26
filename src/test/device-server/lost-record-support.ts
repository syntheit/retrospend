/** A phone that starts again with some of its records unreadable. */
import {
	recordKey,
	type WireRecord,
} from "@retrospend/api-contract/protection-rows";
import {
	memoryStore,
	openProtectedStore,
} from "../../../packages/device-sync/src";
import type { DeviceDb } from "../../../packages/device-sync/src/types";
import type { on } from "./protection-switch-support";

export type World = Awaited<ReturnType<typeof on>>;
export const nameOf = (r: WireRecord) => recordKey(r).join(":");

/** The phone as it starts again with these records unreadable: another app opened on a copy of its stores. */
export async function without(
	w: World,
	lost: ReadonlySet<string>,
	from: Pick<World["phone"], "cache" | "actions"> = w.phone,
	/** The person gave them up, and that is not sent yet. */
	isGivenUp = false,
) {
	const [cache, actions] = [memoryStore(), memoryStore()];
	for (const [key, value] of await from.actions.entries(""))
		await actions.set(key, value);
	const entries = (await from.cache.entries("")).flatMap(
		([key, value]): [string, string][] => {
			if (!key.startsWith("record:")) return [[key, value]];
			const held = JSON.parse(value);
			if (!held.p?.row || !lost.has(nameOf(held.p))) return [[key, value]];
			const id = key.slice("record:".length);
			const bad = { v: 0, s: held.s, p: null, bad: "altered" };
			if (isGivenUp) return [[key, JSON.stringify({ ...bad, fix: "give_up" })]];
			return [
				[key, JSON.stringify(bad)],
				[`problem:${id}`, JSON.stringify({ id, kind: "altered" })],
			];
		},
	);
	await cache.commit(entries, 1);
	let db: DeviceDb | undefined;
	const newDb = () => {
		db = w.phone.host.newDb();
		return db;
	};
	const store = await openProtectedStore({
		...w.phone.host,
		newDb,
		cache,
		actions,
	});
	// A phone fills its database at the first look.
	await store.read({ route: ["entry", "defaultRateTypes"], input: undefined });
	const kept = async () => [
		await cache.entries("record:"),
		await actions.entries("action:"),
	];
	/** The rows as they are stored, with the changes that wait on top: not what a screen is shown of them. */
	const all = (table: string) => db?.all(table).map(({ row }) => row) ?? [];
	const stored = (table: string, id: string) =>
		all(table).find((row) => row.id === id);
	return { store, kept, all, stored, cache, actions };
}
