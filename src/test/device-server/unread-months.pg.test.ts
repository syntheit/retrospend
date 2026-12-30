/**
 * No month is closed while this phone cannot read a record: what a close says
 * is the last word on that month on every phone. Once the record can be read,
 * or the person gave it up, months close again. The real store, drive, database
 * and handlers.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { cleanUpKeys } from "~/server/services/protection/switch-test-support";
import { startDrive } from "../../../packages/device-account/src/drive";
import {
	memoryStore,
	openProtectedStore,
} from "../../../packages/device-sync/src";
import { adminDb } from "../pg-harness";
import { endsWithProtectionOff } from "../protected-accounts";
import { DEC_2, NOV_10, type Phone, protectedPerson, rate } from "./due-person";
import { stamps } from "./phone-kit";

endsWithProtectionOff();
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
vi.setConfig({ testTimeout: 240_000, hookTimeout: 240_000 });
beforeAll(() => {
	vi.useFakeTimers({ toFake: ["Date"], now: NOV_10 });
});
beforeEach(async () => {
	vi.setSystemTime(NOV_10);
	await rate("1400");
});
afterAll(async () => {
	vi.useRealTimers();
	await adminDb.exchangeRate.deleteMany({ where: { currency: "ARS" } });
	await cleanUpKeys();
});

type Row = Record<string, unknown>;
type Cache = Phone["cache"];
const rowsOf = async (cache: Cache, table: string): Promise<Row[]> =>
	(await cache.entries("record:"))
		.map(([, value]) => JSON.parse(value).p)
		.filter((p) => p?.table === table && p.row)
		.map((p) => p.row);

/** The phone started again, unable to read the lunch: 10 dollars of November, 14,000 pesos. */
async function withoutLunch(phone: Phone) {
	await phone.drive.close();
	const [cache, actions] = [memoryStore(), memoryStore()];
	for (const [key, value] of await phone.actions.entries(""))
		await actions.set(key, value);
	const entries = (await phone.cache.entries("")).flatMap(
		([key, value]): [string, string][] => {
			const held = key.startsWith("record:") ? JSON.parse(value) : null;
			if (held?.p?.row?.title !== "Lunch") return [[key, value]];
			const id = key.slice("record:".length);
			const seal = { name: held.seal.name, seen: [] };
			const bad = {
				...{ v: 0, s: held.s, seal, own: null, p: null },
				bad: "altered",
			};
			return [
				[key, JSON.stringify(bad)],
				[`problem:${id}`, JSON.stringify({ id, kind: "altered" })],
			];
		},
	);
	expect(entries.length).toBeGreaterThan(
		(await phone.cache.entries("")).length,
	);
	await cache.commit(entries, 1);
	const host = { ...phone.host, cache, actions };
	const store = await openProtectedStore(host);
	const drive = await startDrive({
		store,
		host,
		notes: memoryStore(),
		serverNow: () => Date.now(),
		stamps,
		changed: () => {},
		startOver: async () => false,
		isGone: () => false,
		after: async () => {},
	});
	return { store, drive, cache };
}

/** What the close of November says is left in Dining; null while the month is open. */
const closedAt = (dining: string) => async (cache: Cache) => {
	const close = (await rowsOf(cache, "MonthClose")).find(
		({ month }) => month === 202611,
	);
	const { envelopes = [] } = (close?.summary ?? {}) as {
		envelopes?: { id: string; left: number }[];
	};
	return envelopes.find(({ id }) => id === dining)?.left ?? null;
};
const WHOLE = -1_380_000;
const WITHOUT_LUNCH = 20_000;

const UNREAD = "record_unreadable";
type Edit = readonly [name: string, input: object];
const targetOf = (envelopeId: string): Edit => [
	"Target",
	{
		id: randomUUID(),
		envelopeId,
		kind: "MONTHLY",
		target: { kind: "MONTHLY", amount: "300" },
	},
];
/** What the dry run of a change of the budget says, and then the change. */
async function editing(
	store: Awaited<ReturnType<typeof withoutLunch>>["store"],
	[name, input]: Edit,
) {
	const previews = { route: ["budget", `set${name}`], input };
	const route = ["budget", `previewSet${name}`];
	const preview = await store.read({ route, input, previews });
	const write = await store.write({
		...previews,
		key: randomUUID(),
		at: new Date().toISOString(),
		seed: await stamps.seed(),
	});
	return [preview, write].map((o) => (o.ok ? "ok" : o.error.code));
}

it("one phone leaves November open until the record is given up", async () => {
	const w = await protectedPerson();
	const left = closedAt(w.dining);
	const phone = await w.phone();
	await phone.drive.kick();
	const hurt = await withoutLunch(phone);
	vi.setSystemTime(DEC_2);
	await hurt.drive.kick();
	expect(await left(hurt.cache)).toBeNull();
	// Nor does a look at the budget close it, or a write.
	const client = hurt.drive.forClient;
	const month = { route: ["budget", "month"], input: {} };
	expect(await client.read(month)).toMatchObject({ ok: true });
	const added = await client.write({
		key: "tea",
		route: ["expenses", "create"],
		input: { title: "Tea", amount: "1", currency: "ARS", date: "2026-12-02" },
		at: new Date().toISOString(),
		seed: await stamps.seed(),
	});
	expect(added).toMatchObject({ ok: true });
	await hurt.drive.kick();
	expect(await left(hurt.cache)).toBeNull();
	// A change of the budget closes what is over before it begins: it is refused,
	// and its preview says so before.
	const target = targetOf(w.dining);
	expect(await editing(hurt.store, target)).toEqual([UNREAD, UNREAD]);
	const style: Edit = [
		"Style",
		{ id: randomUUID(), style: "FLEX", haveNow: "1000" },
	];
	expect(await editing(hurt.store, style)).toEqual([UNREAD, UNREAD]);
	const [issue] = await hurt.store.issues();
	expect(await hurt.store.discard(String(issue?.id), "altered")).toBe("done");
	await hurt.drive.recount();
	await hurt.drive.kick();
	expect(await left(hurt.cache)).toBe(WITHOUT_LUNCH);
	expect(await editing(hurt.store, target)).toEqual(["ok", "ok"]);
	await hurt.drive.close();
});

it("what is due is posted in a vault that nobody can prove, also while a change there was nothing to send of waits for that", async () => {
	const w = await protectedPerson();
	const [one, two] = [await w.phone(), await w.phone()];
	await one.drive.kick();
	await two.drive.kick();
	const write = async ({ drive }: Phone, route: string, input: object) => {
		const outcome = await drive.forClient.write({
			key: randomUUID(),
			route: route.split("."),
			input,
			at: new Date().toISOString(),
			seed: await stamps.seed(),
		});
		expect(outcome, JSON.stringify(outcome)).toMatchObject({ ok: true });
		await drive.kick();
	};
	const vault = () =>
		adminDb.vaultRecord.findMany({ where: { userId: w.userId } });
	const before = new Set((await vault()).map(({ id }) => id));
	const [lunch] = (await rowsOf(two.cache, "Expense")).filter(
		({ title }) => title === "Lunch",
	);
	// Not one of the income categories: an expense takes none of those.
	const other = (await rowsOf(two.cache, "Category")).find(
		({ name }) => name === "Rent",
	);
	const filed = { ids: [lunch?.id], categoryId: other?.id };
	await write(two, "expenses.bulkCategory", filed);
	await write(two, "categories.create", { name: "Lost", color: "amber" });
	// The disk damages the nonce of the new one, so its sealing is anybody's guess.
	const lost = (await rowsOf(two.cache, "Category")).find(
		({ name }) => name === "Lost",
	);
	const held = (await two.cache.entries("record:")).find(
		([, value]) => JSON.parse(value).p?.row?.id === lost?.id,
	);
	const id = String(held?.[0]).slice("record:".length);
	expect(before.has(id)).toBe(false);
	const wire = (await vault()).find((r) => r.id === id);
	const bytes = Buffer.from(wire?.ciphertext ?? []);
	bytes[20] = 255 - (bytes[20] as number);
	await adminDb.vaultRecord.update({
		where: { userId_id: { userId: w.userId, id } },
		data: { ciphertext: bytes },
	});
	await one.drive.kick();
	expect((await one.store.issues()).map(({ kind }) => kind)).toContain(
		"withheld",
	);
	await write(one, "expenses.bulkCategory", filed);
	const waits = (await one.actions.entries("action:")).filter(
		([, value]) => JSON.parse(value).isIdle,
	);
	expect(waits).toHaveLength(1);
	const synced = one.drive.status().lastSyncedAt;
	// Rent is due on November 28.
	const DUE = Date.parse("2026-11-28T15:00:00.000Z");
	vi.setSystemTime(DUE);
	await rate("1500");
	await one.drive.kick();
	const titles = (await rowsOf(one.cache, "Expense")).map((r) => r.title);
	expect(titles).toContain("Rent");
	expect(one.drive.status().sync).toBe("ok");
	expect(one.drive.status().lastSyncedAt).not.toBe(synced);
	for (const { drive } of [one, two]) await drive.close();
});

it("a change of the budget that waited when the record was lost is refused and listed, and closes nothing for the next one", async () => {
	const w = await protectedPerson();
	const phone = await w.phone();
	await phone.drive.kick();
	vi.setSystemTime(DEC_2);
	// Whole, it closes November with it.
	expect(await editing(phone.store, targetOf(w.dining))).toEqual(["ok", "ok"]);
	const hurt = await withoutLunch(phone);
	expect(await editing(hurt.store, targetOf(w.dining))).toEqual([
		UNREAD,
		UNREAD,
	]);
	await hurt.drive.kick();
	expect(await hurt.store.issues()).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				kind: "refused",
				error: { code: UNREAD, status: 409 },
			}),
		]),
	);
	expect(await closedAt(w.dining)(hurt.cache)).toBeNull();
	await hurt.drive.close();
});

it("of two phones, the one that can read it closes November, and the other leaves that as it is", async () => {
	const w = await protectedPerson();
	const left = closedAt(w.dining);
	const [one, two] = [await w.phone(), await w.phone()];
	await one.drive.kick();
	await two.drive.kick();
	await one.drive.kick();
	const hurt = await withoutLunch(one);
	vi.setSystemTime(DEC_2);
	await hurt.drive.kick();
	await two.drive.kick();
	expect(await left(two.cache)).toBe(WHOLE);
	for (const day of ["2026-12-20", "2026-12-21"]) {
		vi.setSystemTime(Date.parse(`${day}T15:00:00Z`));
		await hurt.drive.kick();
		// Every edit makes the figures of closed months again.
		expect(await editing(hurt.store, targetOf(w.dining))).toEqual([
			UNREAD,
			UNREAD,
		]);
		await hurt.drive.kick();
		await two.drive.kick();
		expect([await left(hurt.cache), await left(two.cache)]).toEqual([
			WHOLE,
			WHOLE,
		]);
	}
	// The other phone writes the lunch again, so this one can read it: nothing is in the way any more.
	const lunch = (await rowsOf(two.cache, "Expense")).find(
		({ title }) => title === "Lunch",
	);
	const again = await two.store.write({
		key: randomUUID(),
		route: ["expenses", "update"],
		input: {
			id: lunch?.id,
			title: "Lunch, 10 dollars",
			amount: "10",
			currency: "USD",
			date: "2026-11-10",
			categoryId: lunch?.categoryId,
		},
		at: new Date().toISOString(),
		seed: await stamps.seed(),
	});
	expect(again).toMatchObject({ ok: true });
	await two.drive.kick();
	await hurt.drive.kick();
	expect(await hurt.store.isUnread()).toBe(false);
	expect(await editing(hurt.store, targetOf(w.dining))).toEqual(["ok", "ok"]);
	await hurt.drive.close();
	await two.drive.close();
});
