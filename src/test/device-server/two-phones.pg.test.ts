/**
 * Two phones of one protected account that write at the same time, over the
 * server's own handlers in the built bundle, the real vault routes and an
 * account that was really turned on. What a person must find afterwards: every
 * edit, the right balance, no envelope below its money, nothing booked twice.
 * packages/device-sync/test holds the same rules against many more orders of
 * events, over small handlers of its own.
 */
import { randomBytes, randomUUID } from "node:crypto";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { cleanUpKeys } from "~/server/services/protection/switch-test-support";
import { protectedClient } from "../../../packages/device-server/src";
import {
	type Action,
	type Host,
	openProtectedStore,
	type ProtectedStore,
} from "../../../packages/device-sync/src";
import { LEASE_MS } from "../../../packages/device-sync/src/lease";
import { adminDb, openTransactionsEnded } from "../pg-harness";
import { endsWithProtectionOff } from "../protected-accounts";
import { NOV_10, protectedPerson, rate } from "./due-person";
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
afterAll(async () => {
	vi.useRealTimers();
	await adminDb.exchangeRate.deleteMany({ where: { currency: "ARS" } });
	await cleanUpKeys();
});
beforeEach(async () => {
	vi.setSystemTime(NOV_10);
	await rate("1400");
});

/** A minute passes, so no two things happen at once. */
const tick = () => vi.setSystemTime(Date.now() + 60_000);
/** "syncing" is an honest answer while another run's transaction holds the feed back. */
async function synced(store: ProtectedStore) {
	for (;;) {
		await openTransactionsEnded();
		const result = await store.sync();
		if (result.status !== "syncing") {
			expect(result).toMatchObject({ status: "ok" });
			return result;
		}
	}
}

type World = Awaited<ReturnType<typeof protectedPerson>>;
async function phoneOf(w: World) {
	const { store, host } = await w.phone();
	const api = protectedClient(w.api, store, {
		...stamps,
		now: () => new Date(),
	});
	const sync = () => synced(store);
	return { store, host, api, sync };
}
type Phone = Awaited<ReturnType<typeof phoneOf>>;
async function twoPhones() {
	const w = await protectedPerson();
	return { w, a: await phoneOf(w), b: await phoneOf(w) };
}

const all = { limit: 50, filter: "range=all" } as const;
const expenses = async ({ api }: Phone) => (await api.expenses.list(all)).items;
const balances = async ({ api }: Phone) =>
	Object.fromEntries(
		(await api.accounts.list({})).accounts.map((a) => [
			a.name,
			a.balance.minor,
		]),
	);
/** What every screen reads, on both phones and on one that joins now. */
async function agree(w: World, ...phones: Phone[]) {
	for (const phone of [...phones, ...phones]) await phone.sync();
	const shown = async (phone: Phone) => ({
		expenses: await expenses(phone),
		accounts: await phone.api.accounts.list({}),
		categories: await phone.api.categories.list({}),
		month: await phone.api.budget.month({}),
		glance: await phone.api.figures.glance(),
	});
	const fresh = await shown(await phoneOf(w));
	for (const phone of phones) expect(await shown(phone)).toEqual(fresh);
}
const account = async ({ api }: Phone, name: string, balance: string) =>
	(
		await api.accounts.create({
			name,
			type: "CASH",
			currency: "ARS",
			balance,
		} as never)
	).result.id;
const action = (route: string, input: object): Action => ({
	key: randomUUID(),
	route: route.split("."),
	input,
	at: new Date().toISOString(),
	seed: randomBytes(32).toString("base64url"),
});

describe("two phones over the real handlers", () => {
	it("P14: two phones editing different fields of one row keep both edits", async () => {
		const { w, a, b } = await twoPhones();
		const [lunch] = await expenses(a);
		const saved = await a.api.expenses.get({ id: lunch?.entityId as string });
		// From before the app knew rate types: the first save fills one in.
		expect(saved).toMatchObject({ title: "Lunch", rateType: null });
		const form = {
			id: saved.id,
			title: "Lunch",
			amount: "10",
			currency: "USD",
			date: "2026-11-10",
			categoryId: saved.categoryId ?? undefined,
			excludeFromAnalytics: false,
			expectedUpdatedAt: saved.updatedAt,
		};
		const { id, version } = (await a.api.categories.list({})).items.find(
			(c) => c.id === saved.categoryId,
		) as { id: string; version: number };
		await a.api.expenses.update({ ...form, title: "Dinner" });
		await a.api.categories.update({
			id,
			name: "Eating out",
			expectedVersion: version,
		});
		tick();
		await b.api.expenses.update({ ...form, amount: "25" });
		await b.api.categories.update({
			id,
			color: "rose",
			expectedVersion: version,
		});
		await a.sync();
		await b.sync();
		await agree(w, a, b);
		expect(await a.api.expenses.get({ id: form.id })).toMatchObject({
			title: "Dinner",
			amount: { minor: 2500, currency: "USD" },
			rateType: "blue",
			categoryId: id,
		});
		expect(
			(await a.api.categories.list({})).items.find((c) => c.id === id),
		).toMatchObject({ name: "Eating out", color: "rose" });
		for (const { store } of [a, b]) expect(await store.issues()).toEqual([]);
	});

	it("P15: two phones editing the same field keep the later one and list it, whichever syncs first", async () => {
		for (const isLaterFirst of [false, true]) {
			const { w, a, b } = await twoPhones();
			const [lunch] = await expenses(a);
			const form = {
				id: lunch?.entityId as string,
				title: "Lunch",
				currency: "USD",
				date: "2026-11-10",
				excludeFromAnalytics: false,
			};
			await a.api.expenses.update({ ...form, amount: "11" });
			tick();
			await b.api.expenses.update({ ...form, amount: "12" });
			const [first, second] = isLaterFirst ? [b, a] : [a, b];
			await first.sync();
			await second.sync();
			await agree(w, a, b);
			expect(await a.api.expenses.get({ id: form.id })).toMatchObject({
				amount: { minor: 1200, currency: "USD" },
			});
			expect(await first.store.issues()).toEqual([]);
			const [mine, theirs] = isLaterFirst ? ["11", "12"] : ["12", "11"];
			expect(await second.store.issues()).toMatchObject([
				{
					kind: "overwritten",
					clashes: [
						{
							kept: isLaterFirst ? "theirs" : "mine",
							mine: { amount: mine },
							theirs: { amount: theirs },
						},
					],
				},
			]);
		}
	});

	it("an edit that was open while the other phone's change came in is refused, and saved over the newer row", async () => {
		const { w, a, b } = await twoPhones();
		const id = randomUUID();
		const form = {
			id,
			title: "Kiosk",
			amount: "10",
			currency: "ARS",
			date: "2026-11-10",
			excludeFromAnalytics: false,
		};
		await a.api.expenses.create(form);
		await a.sync();
		await b.sync();
		const read = (phone: Phone) => phone.api.expenses.get({ id });
		// Both open Edit on the 10. The first one makes it 20.
		const opened = (await read(b)).updatedAt;
		tick();
		await a.api.expenses.update({
			...form,
			amount: "20",
			expectedUpdatedAt: (await read(a)).updatedAt,
		});
		await a.sync();
		tick();
		// It arrives while the second one's form still says 10.
		await b.sync();
		const stale = { ...form, title: "Newsstand", expectedUpdatedAt: opened };
		const refused = { code: "expense_changed", status: 409 };
		await expect(b.api.expenses.previewUpdate(stale)).rejects.toMatchObject(
			refused,
		);
		await expect(b.api.expenses.update(stale)).rejects.toMatchObject(refused);
		expect(await read(b)).toMatchObject({
			title: "Kiosk",
			amount: { minor: 2000, currency: "ARS" },
		});
		expect(await b.store.issues()).toEqual([]);

		await b.api.expenses.update({
			...stale,
			amount: "20",
			expectedUpdatedAt: (await read(b)).updatedAt,
		});
		await agree(w, a, b);
		for (const phone of [a, b]) {
			expect(await read(phone)).toMatchObject({
				title: "Newsstand",
				amount: { minor: 2000, currency: "ARS" },
			});
			expect(await phone.store.issues()).toEqual([]);
		}
	});

	it("a change the phone has not heard of yet still follows the other phone, for an expense and for an account", async () => {
		const { w, a, b } = await twoPhones();
		const cash = await account(a, "Cash", "1000");
		const bank = await account(a, "Bank", "0");
		const id = randomUUID();
		const form = {
			id,
			title: "Kiosk",
			amount: "10",
			currency: "ARS",
			date: "2026-11-10",
			excludeFromAnalytics: false,
		};
		await a.api.expenses.create(form);
		await a.sync();
		await b.sync();
		const { updatedAt } = await b.api.expenses.get({ id });
		const { version } = await b.api.accounts.get({ id: cash });
		tick();
		await a.api.expenses.update({ ...form, amount: "20" });
		await a.api.transfers.create({
			id: randomUUID(),
			fromAccountId: cash,
			toAccountId: bank,
			fromAmount: "300.25",
		});
		await a.sync();
		tick();
		const rename = {
			id: cash,
			name: "Wallet",
			type: "CASH",
			currency: "ARS",
			balance: "1000",
			isLiquid: false,
			expectedVersion: version,
			expectedBalance: "1000",
		} as const;
		await b.api.expenses.update({
			...form,
			title: "Newsstand",
			expectedUpdatedAt: updatedAt,
		});
		await b.api.accounts.update(rename);
		await agree(w, a, b);
		expect(await b.api.expenses.get({ id })).toMatchObject({
			title: "Newsstand",
			amount: { minor: 2000, currency: "ARS" },
		});
		// 1000 - 300.25.
		expect(await balances(b)).toMatchObject({ Wallet: 69_975, Bank: 30_025 });
		expect(await b.store.issues()).toEqual([]);

		// Now it knows of the transfer, and the same form is an old one.
		await expect(
			b.api.accounts.update({ ...rename, name: "Purse" }),
		).rejects.toMatchObject({ code: "account_changed", status: 409 });
		expect(await balances(b)).toMatchObject({ Wallet: 69_975 });
	});

	it("P16: two phones moving money on one account end with the right balance", async () => {
		const { w, a, b } = await twoPhones();
		const cash = await account(a, "Cash", "1000");
		const bank = await account(a, "Bank", "1000");
		await a.sync();
		await b.sync();
		const move = ({ api }: Phone, fromAmount: string) =>
			api.transfers.create({
				id: randomUUID(),
				fromAccountId: cash,
				toAccountId: bank,
				fromAmount,
			});
		const income = ({ api }: Phone, amount: string) =>
			api.income.create({
				id: randomUUID(),
				title: "Sold a chair",
				amount,
				currency: "ARS",
				into: cash,
			});
		await move(a, "300.25");
		await income(b, "50");
		await a.sync();
		await b.sync();
		await income(a, "9.50");
		await move(b, "0.75");
		await agree(w, a, b);
		// 1000 - 300.25 + 50 + 9.50 - 0.75, and 1000 + 301.
		for (const phone of [a, b]) {
			expect(await balances(phone)).toMatchObject({
				Cash: 75_850,
				Bank: 130_100,
			});
			expect(await phone.store.issues()).toEqual([]);
		}
	});

	it("P51: two phones moving budget money cannot break an envelope's cap", async () => {
		const { w, a, b } = await twoPhones();
		await a.api.budget.setStyle({
			id: randomUUID(),
			style: "EVERY_DOLLAR",
			haveNow: "1000",
		});
		const { dining, rent } = w;
		const envelope = async ({ api }: Phone, id: string) =>
			(await api.budget.month({}))?.groups
				.flatMap((g) => g.envelopes)
				.find((e) => e.id === id)?.assigned.minor ?? Number.NaN;
		await a.api.budget.assign({
			batchId: randomUUID(),
			month: 202611,
			mode: "set",
			items: [
				{ id: randomUUID(), envelopeId: rent, amount: "100" },
				{ id: randomUUID(), envelopeId: dining, amount: "0" },
			],
		} as never);
		await a.sync();
		await b.sync();
		expect(await envelope(b, rent)).toBe(10_000);
		const move = ({ api }: Phone, amount: string) =>
			api.budget.move({
				id: randomUUID(),
				month: 202611,
				from: rent,
				to: dining,
				amount,
				kind: "MOVE",
			});
		await move(a, "70");
		tick();
		// Each fits what this phone knows.
		await move(b, "60");
		await move(b, "30");
		await a.sync();
		await b.sync();
		await agree(w, a, b);
		// 100 held: 70 and 30 fit, 60 does not.
		for (const phone of [a, b])
			expect([
				await envelope(phone, rent),
				await envelope(phone, dining),
			]).toEqual([0, 10_000]);
		expect(await a.store.issues()).toEqual([]);
		expect(await b.store.issues()).toMatchObject([
			{
				kind: "refused",
				action: { route: ["budget", "move"], input: { amount: "60" } },
			},
		]);
	});

	it("P49: a double tap books once, and gets the same answer after it was sent", async () => {
		const { w, a, b } = await twoPhones();
		const cash = await account(a, "Cash", "1000");
		const bank = await account(a, "Bank", "0");
		const writes = [
			action("expenses.create", {
				title: "Taxi",
				amount: "100",
				currency: "ARS",
				date: "2026-11-10",
			}),
			action("transfers.create", {
				fromAccountId: cash,
				toAccountId: bank,
				fromAmount: "100",
			}),
		];
		for (const one of writes) {
			const [first, second] = await Promise.all([
				a.store.write(one),
				a.store.write(one),
			]);
			expect(first.ok).toBe(true);
			expect(second).toEqual(first);
			await a.sync();
			expect(await a.store.write(one)).toEqual(first);
		}
		await agree(w, a, b);
		expect(await balances(b)).toMatchObject({ Cash: 90_000, Bank: 10_000 });
		expect(
			(await expenses(b)).filter(({ title }) => title === "Taxi"),
		).toHaveLength(1);
	});

	it("P49: a crash before any step of a write or its sync never books twice and loses nothing", async () => {
		const { w, a, b } = await twoPhones();
		const cash = await account(a, "Cash", "100000");
		const bank = await account(a, "Bank", "0");
		await a.sync();
		/** The app on what the phone holds, dead from the step it is told on. */
		const appOn = (host: Host, crashIn = Number.POSITIVE_INFINITY) => {
			let left = crashIn;
			/** One step of the app: a write to a store, or a call to the vault. */
			const step = async <T>(work: () => Promise<T>): Promise<T> => {
				if (--left < 0) throw new Error("stopped");
				return work();
			};
			const { actions, cache, vault } = host;
			const dying: Host = {
				...host,
				vault: {
					changes: (q) => step(() => vault.changes(q)),
					writes: (q) => step(() => vault.writes(q)),
				},
				actions: {
					...actions,
					set: (key, value) => step(() => actions.set(key, value)),
					swap: (key, from, to) => step(() => actions.swap(key, from, to)),
					delete: (key) => step(() => actions.delete(key)),
				},
				cache: {
					...cache,
					commit: (entries, turn) => step(() => cache.commit(entries, turn)),
				},
			};
			return {
				open: () => openProtectedStore(dying),
				isAlive: () => left >= 0,
			};
		};
		let booked = 0;
		for (let crashIn = 0; ; crashIn++) {
			const one = action("transfers.create", {
				fromAccountId: cash,
				toAccountId: bank,
				fromAmount: "1",
			});
			const app = appOn(a.host, crashIn);
			const run = async () => {
				const store = await app.open();
				const said = await store.write(one);
				expect(said.ok).toBe(true);
				await store.sync();
			};
			await run().catch((error) => {
				if (app.isAlive()) throw error;
			});
			// The lease of the one that died has run out by the time it starts again.
			vi.setSystemTime(Date.now() + LEASE_MS + 1000);
			const again = await appOn(a.host).open();
			// The outbox asks with the same key until it has an answer.
			expect((await again.write(one)).ok).toBe(true);
			booked++;
			await synced(again);
			expect(await again.issues(), `step ${crashIn}`).toEqual([]);
			await b.sync();
			expect(await balances(b), `step ${crashIn}`).toMatchObject({
				Cash: 10_000_000 - booked * 100,
				Bank: booked * 100,
			});
			if (app.isAlive()) break;
		}
		expect(booked).toBeGreaterThan(8);
		await agree(w, b);
	});
});
