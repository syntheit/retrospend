/** A phone that starts again with some of its records unreadable. */
import { contract } from "@retrospend/api-contract";
import { listContractRoutes } from "@retrospend/api-contract/common";
import { placeOf } from "@retrospend/api-contract/protection-places";
import {
	recordKey,
	type WireRecord,
} from "@retrospend/api-contract/protection-rows";
import { expect } from "vitest";
import { protectedClient } from "../../../packages/device-server/src";
import {
	memoryStore,
	openProtectedStore,
} from "../../../packages/device-sync/src";
import { countWaiting } from "../../../packages/device-sync/src/action-log";
import type { DeviceDb } from "../../../packages/device-sync/src/types";
import { stamps } from "./phone-kit";
import { forgetLimits } from "./phones";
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
			const seal = { name: held.seal.name, seen: [] };
			const bad = {
				...{ v: 0, s: held.s, seal, own: null, p: null },
				bad: "altered",
			};
			const word = { fix: "give_up", asked: true };
			if (isGivenUp) return [[key, JSON.stringify({ ...bad, ...word })]];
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

/**
 * Sends what this phone did, all of it. A change that still waits runs again on
 * every copy made of the phone (`without`): a copy that is whole makes the
 * figures of a closed month with it, and one with an unread record refuses it,
 * so the two would no longer stand on the same rows.
 */
export async function sendAll({ store, actions }: World["phone"]) {
	await forgetLimits();
	expect((await store.sync()).status).toBe("ok");
	expect(await countWaiting(actions)).toBe(0);
}

/** The value of a call through the app's client over this store, or the code it was refused with. */
export async function askOver(
	w: World,
	store: World["phone"]["store"],
	route: string,
	input: unknown,
	// biome-ignore lint/suspicious/noExplicitAny: answers of every shape
): Promise<{ value?: any; code?: string }> {
	const api = protectedClient(w.input.api, store, {
		...stamps,
		now: () => new Date(),
	}) as unknown as Record<
		string,
		Record<string, (input: unknown) => Promise<unknown>>
	>;
	const [group, name] = route.split(".") as [string, string];
	try {
		return { value: await api[group]?.[name]?.(input) };
	} catch (error) {
		const { code } = error as { code?: string };
		if (!code) throw error;
		return { code };
	}
}

export const isPreview = (route: string) => /\.preview[A-Z]/.test(route);
export const writeNamed = (preview: string) =>
	preview.replace(/\.preview(.)/, (_all, c: string) => `.${c.toLowerCase()}`);
/** Every write of the contract that a phone answers and that has a dry run. */
export const PREVIEWED: ReadonlySet<string> = new Set(
	listContractRoutes(contract)
		.filter((route) => placeOf(route) === "phone" && route.meta.previewOf)
		.map(({ key }) => writeNamed(key.join("."))),
);
