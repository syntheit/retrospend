/**
 * A record this phone cannot read takes no screen down: every personal read is
 * answered over what is left, whichever record it is, and says that something
 * may be missing. The real store, database and handlers, over an account with a
 * row in every sealed table.
 */
import { randomInt } from "node:crypto";
import type { WireRecord } from "@retrospend/api-contract/protection-rows";
import { recordKey } from "@retrospend/api-contract/protection-rows";
import { expect, it, vi } from "vitest";
import {
	personalReads,
	type Read,
} from "../../../packages/device-account/src/reads";
import {
	memoryStore,
	openProtectedStore,
} from "../../../packages/device-sync/src";
import { stamps } from "./phone-kit";
import { on, switchSuite } from "./protection-switch-support";

switchSuite();

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined, getAll: () => [] }),
}));
vi.mock("~/env", async (importOriginal) => {
	const actual = await importOriginal<typeof import("~/env")>();
	return {
		...actual,
		env: new Proxy(actual.env, {
			get: (target, key) =>
				key === "ADVANCED_PROTECTION_ENABLED" ? true : Reflect.get(target, key),
		}),
	};
});

type World = Awaited<ReturnType<typeof on>>;
const nameOf = (r: WireRecord) => recordKey(r).join(":");

/** The phone as it starts again with these records unreadable: another app opened on a copy of its stores. */
async function without(w: World, lost: ReadonlySet<string>) {
	const [cache, actions] = [memoryStore(), memoryStore()];
	for (const [key, value] of await w.phone.actions.entries(""))
		await actions.set(key, value);
	const entries = (await w.phone.cache.entries("")).flatMap(
		([key, value]): [string, string][] => {
			if (!key.startsWith("record:")) return [[key, value]];
			const held = JSON.parse(value);
			if (!held.p?.row || !lost.has(nameOf(held.p))) return [[key, value]];
			const id = key.slice("record:".length);
			const bad = { v: 0, s: held.s, p: null, bad: "altered" };
			return [
				[key, JSON.stringify(bad)],
				[`problem:${id}`, JSON.stringify({ id, kind: "altered" })],
			];
		},
	);
	await cache.commit(entries, 1);
	const store = await openProtectedStore({ ...w.phone.host, cache, actions });
	const kept = async () => [
		await cache.entries("record:"),
		await actions.entries("action:"),
	];
	return { store, kept };
}

/** One call of every route a screen reads. */
function screenReads(rows: readonly WireRecord[], zone: string): Read[] {
	const first = new Map<string, Read>();
	for (const read of personalReads(rows, Date.now(), zone))
		if (!first.has(read.route)) first.set(read.route, read);
	return [
		...first.values(),
		{ route: "phone.export", input: undefined },
		{ route: "expenses.previewCreate", input: NEW_EXPENSE },
	];
}
const NEW_EXPENSE = {
	title: "Tea",
	amount: "10",
	currency: "ARS",
	date: "2026-10-06",
};

/** The reads that broke, by what was lost. A plain refusal is an answer: what was asked for may be what is gone. */
async function broken(
	w: World,
	lost: readonly string[],
	reads: readonly Read[],
) {
	const { store, kept } = await without(w, new Set(lost));
	const before = await kept();
	expect(await store.isPartial()).toBe(true);
	const found: string[] = [];
	for (const { route, input } of reads) {
		const outcome = await store.read({ route: route.split("."), input });
		if (!outcome.ok && outcome.error.status >= 500)
			found.push(`${route} without ${lost.map((l) => l.split(":")[0])}`);
	}
	// What was left out or cleared for a read is written nowhere.
	expect(await kept()).toEqual(before);
	return found;
}

/** All of a small table, some of a large one. */
function sampleOf(rows: readonly WireRecord[]): string[] {
	const tables = new Map<string, string[]>();
	for (const r of rows)
		tables.set(r.table, [...(tables.get(r.table) ?? []), nameOf(r)]);
	return [...tables.values()].flatMap((names) =>
		names.length <= 12
			? names
			: names.filter((_, i) => i % Math.ceil(names.length / 4) === 0),
	);
}

it("answers every read whichever record is unreadable, and with many of them", async () => {
	const w = await on();
	const rows = w.before.rows as WireRecord[];
	const reads = screenReads(rows, w.phone.host.timeZone());
	const whole = await without(w, new Set());
	expect(await whole.store.isPartial()).toBe(false);
	const found: string[] = [];
	const sample = sampleOf(rows);
	for (const name of sample) found.push(...(await broken(w, [name], reads)));
	expect([sample.length, reads.length].map((n) => n > 50)).toEqual([
		true,
		true,
	]);
	expect([...new Set(found)]).toEqual([]);
	const all = rows.map(nameOf);
	for (let round = 0; round < 25; round++) {
		const lost = Array.from(
			{ length: 14 },
			() => all[randomInt(all.length)] as string,
		);
		expect(await broken(w, lost, reads), lost.join(" ")).toEqual([]);
	}
}, 600_000);

it("still takes a new expense without an envelope or a category, and shows it", async () => {
	const w = await on();
	const rows = w.before.rows as WireRecord[];
	const lost = rows.filter((r) => ["Envelope", "Category"].includes(r.table));
	const { store } = await without(w, new Set(lost.map(nameOf)));
	const added = await store.write({
		key: "tea",
		route: ["expenses", "create"],
		input: NEW_EXPENSE,
		at: new Date().toISOString(),
		seed: await stamps.seed(),
	});
	expect(added).toMatchObject({ ok: true });
	const list = await store.read({
		route: ["expenses", "list"],
		input: { limit: 200, filter: "range=all" },
	});
	expect(JSON.stringify(list)).toContain('"Tea"');
	const glance = await store.read({
		route: ["figures", "glance"],
		input: undefined,
	});
	expect(glance).toMatchObject({ ok: true });
}, 240_000);
