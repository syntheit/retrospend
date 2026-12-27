/**
 * Phone B holds changes nobody else has when phone A turns protection off.
 * After the person confirmed it on B, B's changes go to the server as ordinary
 * calls (packages/device-account, send-on.ts), here over the real routes. That
 * nothing is sent before the person confirmed is the app's part
 * (apps/mobile/src/protection/lifecycle-elsewhere.test.ts).
 *
 * The person and the clock are those of due-work.pg.test.ts: on December 2
 * Rent and Salary are due, and both B and, once it may, the server post them.
 */

import { randomUUID } from "node:crypto";
import type { RetrospendClient } from "@retrospend/api-client";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import {
	cleanUpKeys,
	secretOf,
} from "~/server/services/protection/switch-test-support";
import { sweepRecurringAutoPost } from "~/server/services/recurring-auto-post";
import { stagedMarkOf } from "../../../packages/device-account/src/durable-part";
import {
	countToSend,
	openSendOn,
} from "../../../packages/device-account/src/send-on";
import { turnOff } from "../../../packages/device-account/src/turn-off";
import { protectedClient } from "../../../packages/device-server/src";
import { confirmedIn } from "../../../packages/device-sync/src";
import { adminDb, openTransactionsEnded } from "../pg-harness";
import { endsWithProtectionOff } from "../protected-accounts";
import {
	DEC_2,
	NOV_10,
	type Phone,
	protectedPerson,
	rate,
	signedIn,
} from "./due-person";
import { type Net, remote, stamps, timed } from "./phone-kit";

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

type World = Awaited<ReturnType<typeof protectedPerson>>;

/** The app's client on a protected phone; nothing it does starts a sync. */
const clientOf = (w: World, phone: Phone) =>
	protectedClient(w.api, phone.store, { ...stamps, now: () => new Date() });
const all = { limit: 50, filter: "range=all" } as const;
const day = (date: string) => ({ currency: "ARS", date });

/** Phone A turns it off, as its app does. */
async function turnItOff(w: World, a: Phone) {
	expect((await a.store.sync()).status).toBe("ok");
	expect(
		await turnOff({
			api: clientOf(w, a),
			timed: { short: timed, long: timed },
			host: a.host as never,
			authKey: secretOf(w.userId),
			unsent: async () => 0,
			marker: { get: async () => null, set: async () => {} },
			newKey: () => randomUUID(),
			onProgress: () => {},
			signal: new AbortController().signal,
			store: a.store,
			scope: w.userId,
			staged: stagedMarkOf(a.actions),
			isAppCurrent: async () => true,
			confirmed: () => confirmedIn(a.host, a.cache),
		}),
	).toEqual({ ok: true });
}

/** B signed in again, and what it asks of the server. */
async function ordinary(w: World, b: Phone) {
	const headers = await signedIn(w.userId);
	const net: Net = { sent: [] };
	const api = remote(() => headers, net);
	const open = () =>
		openSendOn({
			api,
			timed,
			actions: b.actions,
			now: Date.now,
			newName: () => randomUUID(),
			onProgress: () => {},
		});
	return { api, net, open };
}
const writes = (net: Net) => net.sent.filter((r) => !r.startsWith("GET "));

it("an expense dated back into a month the phone closed counts in it once the server computes the budget again", async () => {
	const w = await protectedPerson();
	const phone = await w.phone();
	vi.setSystemTime(DEC_2);
	// Closes November, whose close goes back with the other rows.
	for (let i = 0; i < 3; i++) await phone.drive.kick();
	await phone.drive.close();
	const mine = clientOf(w, phone);
	const month = { month: 202611 };
	const overspent = async (client: RetrospendClient) =>
		(await client.budget.monthSummary(month))?.summary.overspent;
	// Lunch 14,000 and Rent 250,000, less the 700 that were assigned.
	expect(await overspent(mine)).toBe(26_330_000);
	await mine.expenses.create({
		title: "Found the receipt",
		amount: "123456",
		...day("2026-11-20"),
	});
	await phone.store.sync();
	await openTransactionsEnded();
	await turnItOff(w, phone);
	expect(
		await adminDb.monthClose.count({
			where: { book: { createdById: w.userId }, month: 202611 },
		}),
	).toBe(1);
	const { api } = await ordinary(w, phone);
	// And the 123,456 of the receipt.
	expect(await overspent(api)).toBe(38_675_600);
});

describe("protection was turned off on another phone", () => {
	it("sends the person's changes once and in order, lists what is refused, and leaves the phone's own work to the server", async () => {
		const w = await protectedPerson();
		const a = await w.phone();
		const mineA = clientOf(w, a);
		const { expense: coffee } = await mineA.expenses.create({
			title: "Coffee",
			amount: "3000",
			...day("2026-11-10"),
		});
		await a.store.sync();
		await openTransactionsEnded();
		const b = await w.phone();
		const mineB = clientOf(w, b);
		const listed = (await mineB.expenses.list(all)).items.find(
			(e) => e.title === "Lunch",
		);
		const lunch = await mineB.expenses.get({ id: listed?.id as string });
		const lunchAs = (title: string) => ({
			id: lunch.id,
			title,
			amount: "10",
			currency: "USD",
			date: "2026-11-10",
			categoryId: lunch.categoryId ?? undefined,
		});
		await mineA.expenses.update(lunchAs("Lunch with Ana"));

		vi.setSystemTime(DEC_2);
		// B pulled and posted what is due, and could not send it.
		w.net.before = (request) => {
			if (request.url.endsWith("/vault/writes"))
				throw new TypeError("Network request failed");
		};
		await b.drive.kick();
		w.net.before = undefined;
		expect((await mineB.expenses.list(all)).items.map((e) => e.title)).toEqual(
			expect.arrayContaining(["Rent", "Salary"]),
		);
		const { expense: taxi } = await mineB.expenses.create({
			title: "Taxi",
			amount: "5000",
			...day("2026-12-02"),
		});
		await mineB.expenses.update({
			id: taxi.id,
			title: "Taxi",
			amount: "6000",
			...day("2026-12-02"),
		});
		await mineB.expenses.update(lunchAs("Lunch alone"));
		await mineB.expenses.delete({ params: { id: coffee.id }, query: {} });
		const juice = await mineB.expenses.create({
			title: "Juice",
			amount: "800",
			...day("2026-12-02"),
		});
		await mineB.expenses.undo({ token: juice.undo });
		// It builds on the edit the server will refuse.
		await mineB.expenses.delete({ params: { id: lunch.id }, query: {} });
		expect(await countToSend(b.actions)).toBe(7);

		await turnItOff(w, a);
		await openTransactionsEnded();

		const { receipts } = await w.api.protection.state();
		expect(await b.store.period.fits(receipts)).toBe(true);
		// Until the person confirms, B has its rows, and keeps and counts what is new.
		expect((await b.store.sync()).status).not.toBe("ok");
		const { expense: tea } = await mineB.expenses.create({
			title: "Tea",
			amount: "700",
			...day("2026-12-02"),
		});
		expect(
			(await mineB.expenses.list(all)).items.map((e) => e.title).sort(),
		).toEqual(["Rent", "Salary", "Taxi", "Tea"]);
		expect(await countToSend(b.actions)).toBe(8);

		// The server posts what is due, now that it can read the ledger again.
		await sweepRecurringAutoPost(new Date());

		// The answer to the first change is lost, and the app stops there.
		const { api, net, open } = await ordinary(w, b);
		net.after = (request) => {
			if (request.method !== "GET") throw new TypeError("connection lost");
		};
		await expect((await open()).sendAll()).rejects.toThrow();
		expect(writes(net)).toHaveLength(1);
		expect(await countToSend(b.actions)).toBe(8);
		net.after = undefined;
		const list = await open();
		await list.sendAll();

		const now = (await api.expenses.list(all)).items;
		expect(
			now.map((e) => [e.title, e.amount.minor, e.date.slice(0, 10)]).sort(),
		).toEqual([
			["Lunch with Ana", 1000, "2026-11-10"],
			["Rent", 25_000_000, "2026-11-28"],
			["Salary", 100_000, "2026-11-30"],
			["Taxi", 600_000, "2026-12-02"],
			["Tea", 70_000, "2026-12-02"],
		]);
		expect(now.find((e) => e.title === "Tea")?.id).toBe(tea.id);
		expect(net.sent.filter((r) => /recurring|budget/.test(r))).toEqual([]);

		// The two about Lunch wait for the person, with what they said.
		expect(await countToSend(b.actions)).toBe(2);
		const issues = (await open()).issues();
		const about = (name: string) =>
			issues.find((i) => "action" in i && i.action.route.at(-1) === name);
		const [edit, gone] = [about("update"), about("delete")];
		expect(edit).toMatchObject({
			action: {
				route: ["expenses", "update"],
				input: { title: "Lunch alone" },
			},
			error: { status: 409 },
		});
		expect(gone).toMatchObject({
			action: { route: ["expenses", "delete"] },
			error: { code: "held" },
		});
		const sentSoFar = writes(net).length;
		expect(await list.retry(gone?.id as string, "refused")).toMatchObject({
			ok: false,
			error: { code: "held" },
		});
		expect(writes(net)).toHaveLength(sentSoFar);
		// Another run sends nothing twice.
		await (await open()).sendAll();
		expect(writes(net)).toHaveLength(sentSoFar);
		expect(await countToSend(b.actions)).toBe(2);
		await list.discard(edit?.id as string, "refused");
		await list.discard(gone?.id as string, "refused");
		expect(await countToSend(b.actions)).toBe(0);
	});

	it("a change whose answer is lost goes again under its own key: done once, and not listed as refused", async () => {
		const w = await protectedPerson();
		const [a, b] = [await w.phone(), await w.phone()];
		const mine = clientOf(w, b);
		await mine.budget.move({
			id: randomUUID(),
			month: 202611,
			from: w.rent,
			to: w.dining,
			amount: "100",
			kind: "MOVE",
		});
		// An undo names a token and no row: only its key says it is the same one.
		const juice = await mine.expenses.create({
			title: "Juice",
			amount: "800",
			...day("2026-11-10"),
		});
		await mine.expenses.undo({ token: juice.undo });
		await turnItOff(w, a);
		const { api, net, open } = await ordinary(w, b);
		// The first answer to each write is lost, and the app stops there.
		const lost = new Set<string>();
		net.after = (request) => {
			const path = new URL(request.url).pathname;
			if (request.method === "GET" || lost.has(path)) return;
			lost.add(path);
			throw new TypeError("connection lost");
		};
		for (let i = 0; i < 3; i++)
			await expect((await open()).sendAll()).rejects.toThrow();
		await (await open()).sendAll();

		expect(writes(net)).toEqual(
			["budget/move", "expenses", "expenses/undo"].flatMap((path) =>
				Array(2).fill(`POST /api/v1/${path}`),
			),
		);
		expect((await open()).issues()).toEqual([]);
		expect(await countToSend(b.actions)).toBe(0);
		// Rent had 500 pesos and Dining 200; 100 moved, once.
		const assigned = new Map(
			(await api.budget.month({}))?.groups
				.flatMap((g) => g.envelopes)
				.map((e) => [e.id, e.assigned.minor]),
		);
		expect([assigned.get(w.rent), assigned.get(w.dining)]).toEqual([
			40_000, 30_000,
		]);
		expect((await api.expenses.list(all)).items.map((e) => e.title)).toEqual([
			"Lunch",
		]);
	});

	it("an edit that reached the vault without an answer is not said to be refused", async () => {
		const w = await protectedPerson();
		const [a, b] = [await w.phone(), await w.phone()];
		const mine = clientOf(w, b);
		const listed = (await mine.expenses.list(all)).items.find(
			(e) => e.title === "Lunch",
		);
		const id = listed?.id as string;
		await mine.expenses.update({
			id,
			title: "Lunch alone",
			amount: "10",
			currency: "USD",
			date: "2026-11-10",
			categoryId: (await mine.expenses.get({ id })).categoryId ?? undefined,
		});
		w.net.after = (request) => {
			if (request.url.endsWith("/vault/writes"))
				throw new TypeError("connection lost");
		};
		await b.store.sync();
		w.net.after = undefined;
		await openTransactionsEnded();
		await turnItOff(w, a);
		const { api, open } = await ordinary(w, b);
		expect(await countToSend(b.actions)).toBe(1);
		const list = await open();
		await list.sendAll();
		expect(list.issues()).toEqual([]);
		expect((await api.expenses.get({ id })).title).toBe("Lunch alone");
	});

	it("a server that said OFF while it is ON stops at the first change, and nothing of it is lost", async () => {
		const w = await protectedPerson();
		const b = await w.phone();
		const mine = clientOf(w, b);
		for (const title of ["Taxi", "Tea"])
			await mine.expenses.create({
				title,
				amount: "5000",
				...day("2026-11-10"),
			});
		const { net, open } = await ordinary(w, b);
		await expect((await open()).sendAll()).rejects.toMatchObject({
			code: "protected_account",
		});
		expect(writes(net)).toHaveLength(1);
		expect(await countToSend(b.actions)).toBe(2);
		expect((await open()).issues()).toEqual([]);

		expect((await b.store.sync()).status).toBe("ok");
		await openTransactionsEnded();
		const other = await w.phone();
		expect(
			(await clientOf(w, other).expenses.list(all)).items
				.map((e) => e.title)
				.sort(),
		).toEqual(["Lunch", "Taxi", "Tea"]);
	});
});
