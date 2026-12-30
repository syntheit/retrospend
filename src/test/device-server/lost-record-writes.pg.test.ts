/**
 * The budget while this phone cannot read a record it names. A write that
 * cannot run says why, and its preview says the same before; one that can, can
 * in both. Once the person gave the record up nothing is locked any more, and
 * what only held the rows together for a write is sent to nobody. The real
 * store, database and handlers, through the client the app uses.
 */
import { randomUUID } from "node:crypto";
import type { WireRecord } from "@retrospend/api-contract/protection-rows";
import { beforeAll, expect, it, vi } from "vitest";
import { memoryStore } from "../../../packages/device-sync/src";
import { budget } from "../device-db/scenario/budget";
import { plans, rules } from "../device-db/scenario/plans";
import { worldOf } from "../device-db/scenario/world";
import { seedMore } from "../device-db/seed-more";
import { adminDb } from "../pg-harness";
import {
	askOver,
	isPreview,
	PREVIEWED,
	sendAll,
	type World,
	without,
} from "./lost-record-support";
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

type Store = World["phone"]["store"];
// biome-ignore lint/suspicious/noExplicitAny: answers of every shape
type Any = any;

let w: World;
/** The envelope everything without one goes to, and one the person made. */
let [byDefault, own] = ["", ""];
beforeAll(async () => {
	w = await on({
		before: async (userId, ledger) => {
			if (ledger) await seedMore(ledger);
			// One that waits for review keeps an account from turning on.
			await adminDb.importJob.deleteMany({ where: { userId } });
		},
	});
	const rows = w.before.rows as WireRecord[];
	const book = rows.find((r) => r.table === "BudgetBook")?.row;
	byDefault = String(book?.defaultEnvelopeId);
	own = w.ledger?.envelopeIds.find((id) => id !== byDefault) as string;
}, 240_000);

const ask = (store: Store, route: string, input: unknown) =>
	askOver(w, store, route, input);
const previewOf = (route: string) =>
	route.replace(/\.(.)/, (_dot, c: string) => `.preview${c.toUpperCase()}`);
const WRITES = new Set(
	[...PREVIEWED].filter((route) => route.startsWith("budget.")),
);

it("every budget write and its preview answer alike, whichever envelope is lost", async () => {
	const { store } = w.phone;
	const seen = new Set<string>();
	const found: string[] = [];
	const refusedOnly = { unread: new Set<string>(), gone: new Set<string>() };
	async function compare(route: string, input: unknown) {
		seen.add(route);
		for (const id of [byDefault, own])
			for (const isGone of [false, true]) {
				const lost = new Set([`Envelope:${id}`]);
				const phone = await without(w, lost, w.phone, isGone);
				const preview = await ask(phone.store, previewOf(route), input);
				const write = await ask(phone.store, route, input);
				const how = `${route} ${id === own ? "own" : "default"} ${isGone ? "given up" : "unread"}`;
				if (preview.code !== write.code || write.code === "internal")
					found.push(`${how}: ${preview.code}, then ${write.code}`);
				if (write.code === "record_unreadable")
					refusedOnly[isGone ? "gone" : "unread"].add(how);
			}
	}
	const call = async (route: string, input?: unknown): Promise<Any> => {
		if (WRITES.has(route)) await compare(route, input);
		const { value } = await ask(store, route, input);
		if (!isPreview(route)) await sendAll(w.phone);
		return value;
	};
	const world = await worldOf(call, () => "", {
		home: "ARS",
		today: new Date().toISOString().slice(0, 10),
		bobId: w.bobId as string,
		hiddenProjectId: w.ledger?.hiddenProjectId as string,
		guestId: "",
		rateIds: [],
		envelopeIds: w.ledger?.envelopeIds as string[],
	});
	const { undo } = world;
	// A step this ledger has nothing to do for gives nothing to undo.
	world.undo = async (group, write) =>
		write?.undo ? undo(group, write) : undefined;
	for (const part of [budget, plans, rules]) await part(world);
	const { both, id } = world;
	await both("budget.confirmStartingMoney", { id: id(91), amount: "1500" });
	await both("budget.setup", {
		style: "LIMITS",
		groups: [{ key: "g", name: "Spending", role: "SPENDING" }],
		envelopes: [
			{
				key: "a",
				name: "Food",
				groupKey: "g",
				kind: "MONTHLY",
				isDefault: true,
				categoryIds: [],
				target: { kind: "MONTHLY", amount: "500" },
			},
		],
	});
	const debt = world.open.find((a) => a.type.startsWith("LIABILITY"));
	await both("budget.setDebtTerms", {
		assetAccountId: debt.id,
		aprPercent: "12",
		minimum: "10",
		dueDay: 5,
	});
	await both("budget.reset", { batchId: id(90) });
	expect(found).toEqual([]);
	expect([...WRITES].filter((route) => !seen.has(route))).toEqual([]);
	// The lock was there to be seen, and giving up opened it.
	expect(refusedOnly.unread.size).toBeGreaterThan(10);
	expect([...refusedOnly.gone]).toEqual([]);
}, 1_200_000);

/** Every record a phone holds as confirmed, by name. */
async function recordsOf(cache: World["phone"]["cache"]) {
	const records = (await cache.entries("record:")).map(
		([, value]) => JSON.parse(value).p,
	);
	return new Map<string, string>(
		records
			.filter((p) => p?.row)
			.map((p) => [
				`${p.table}:${p.row.id ?? JSON.stringify(p.row)}`,
				JSON.stringify(p.row),
			]),
	);
}

it("once the envelope everything else goes to is given up, a write stores its own changes and nothing that held the rows together", async () => {
	const fresh = await on();
	const book = (fresh.before.rows as WireRecord[]).find(
		(r) => r.table === "BudgetBook",
	)?.row;
	const lost = String(book?.defaultEnvelopeId);
	const to = fresh.ledger?.envelopeIds.find((id) => id !== lost) as string;
	const sendOn = async (store: Store, route: string, input: unknown) =>
		store.write({
			key: randomUUID(),
			route: route.split("."),
			input,
			at: new Date().toISOString(),
			seed: await stamps.seed(),
		});
	for (const style of [
		{ style: "LIMITS" },
		{ style: "EVERY_DOLLAR", haveNow: "1000" },
	]) {
		const input = { id: randomUUID(), ...style };
		const done = await sendOn(fresh.phone.store, "budget.setStyle", input);
		expect(done).toMatchObject({ ok: true });
	}
	expect((await fresh.phone.store.sync()).status).toBe("ok");
	const phone = await without(
		fresh,
		new Set([`Envelope:${lost}`]),
		fresh.phone,
		true,
	);
	const send = (route: string, input: unknown) =>
		sendOn(phone.store, route, input);
	const month = await phone.store.read({
		route: ["budget", "month"],
		input: {},
	});
	const { key } = (month as Any).value.month;
	const before = await recordsOf(phone.cache);
	const item = randomUUID();
	const assign = {
		batchId: randomUUID(),
		month: key,
		mode: "add",
		items: [{ id: item, envelopeId: to, amount: "300" }],
	};
	expect(await send("budget.assign", assign)).toMatchObject({ ok: true });
	// Shown under a name of the app's own, it has no record to change.
	const rename = {
		id: randomUUID(),
		envelopeId: lost,
		name: "Mine",
		expectedVersion: 0,
	};
	expect(await send("budget.updateEnvelope", rename)).toMatchObject({
		ok: false,
		error: { code: "not_found" },
	});
	expect((await phone.store.sync()).status).toBe("ok");
	const after = await recordsOf(phone.cache);
	const changed = [...new Set([...before.keys(), ...after.keys()])].filter(
		(name) => before.get(name) !== after.get(name),
	);
	expect(changed).toEqual([`BudgetMovement:${item}`]);
	// What names the lost one still does, for the day another phone puts it back.
	expect(after.get(`BudgetBook:${book?.id}`)).toContain(lost);
	// Puts every envelope back as the style before had it, and the one made up
	// for the run among them.
	expect(await send("budget.revertStyle", {})).toMatchObject({ ok: true });
	expect(phone.stored("Envelope", lost)).toBeUndefined();
	expect((await phone.store.sync()).status).toBe("ok");
	expect((await recordsOf(phone.cache)).has(`Envelope:${lost}`)).toBe(false);
	// Another phone reads the same.
	const other = await fresh.phone.store.sync();
	expect(other.status).toBe("ok");
	expect(await fresh.phone.store.isUnread()).toBe(false);
}, 240_000);

it("the undo of a deleted income brings it back with one entry in its account, when that was there without the income", async () => {
	const fresh = await on();
	const { store, actions, cache } = fresh.phone;
	const rows = fresh.before.rows as WireRecord[];
	const account = rows.find(
		({ table, row }) =>
			table === "AssetAccount" &&
			!String(row.type).startsWith("LIABILITY") &&
			!row.closedAt,
	)?.row;
	const start = Number(account?.balance);
	const id = randomUUID();
	const pay = {
		...{ id, title: "Pay", amount: "19", currency: account?.currency },
		...{ date: new Date().toISOString().slice(0, 10), into: account?.id },
	};
	const made = await askOver(fresh, store, "income.create", pay);
	expect(made.code).toBeUndefined();
	await sendAll(fresh.phone);
	// What a restore brings back later: the income, its entry, and the money.
	const there = await cache.entries("");
	const gone = await askOver(fresh, store, "income.delete", { id });
	expect(gone.code).toBeUndefined();
	await sendAll(fresh.phone);
	const restored = memoryStore();
	await restored.commit(there, 1);
	// Its record could not be read by then, and the person gave it up.
	const lost = new Set([`Expense:${id}`]);
	const phone = await without(fresh, lost, { cache: restored, actions }, true);
	const legs = () =>
		phone.all("AccountLeg").filter((leg) => leg.expenseId === id);
	const holds = () => {
		const now = phone.stored("AssetAccount", String(account?.id));
		return [now?.balance, now?.countedUnits].map(Number);
	};
	const [balance, counted] = holds();
	expect([legs().length, balance]).toEqual([1, start + 19]);
	const token = gone.value.undo;
	const back = await askOver(fresh, phone.store, "income.undo", { token });
	expect(back.code).toBeUndefined();
	// By hand: one income of 19.
	expect(phone.stored("Expense", id)).toBeTruthy();
	expect(legs()).toHaveLength(1);
	expect(holds()).toEqual([start + 19, counted]);
}, 240_000);
