/**
 * What the server does by itself for an account it can read, done by the
 * phones of a protected one (packages/device-account, due-work.ts and
 * drive.ts): due recurring items post, months close, a Limits month is funded,
 * income rules run and foreign values freeze.
 *
 * Two people with the same ledger, ARS at home. One stays plain and is what
 * the server makes of it: its recurring sweep, then a look at the budget. The
 * other turned protection on, and two phones do the same from the sealed copy,
 * through the real vault. Every figure is worked out by hand below.
 *
 * The clock is frozen. November 10, 2026: 1 USD = 1,400 ARS (blue), and
 *   Rent     ARS 250,000 a month, posts by itself, due November 28
 *   Salary   USD 1,000 a month, income, posts by itself, due November 30
 *   Gym      ARS 9,000, asks first, due November 30: never posted by anyone
 *   Lunch    USD 10 spent on November 10: 14,000.00 ARS at first sight
 *   a rule   10% of any income goes to Dining
 * On November 11 the rate is rewritten to 1,600, and the phones hear of it.
 * They open again on December 2.
 */
import { randomUUID } from "node:crypto";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { asMobile } from "~/server/api/v1/core/__tests__/harness";
import { ipFor } from "~/server/api/v1/vault/__tests__/vault-route-support";
import {
	seedUser,
	setupInput,
} from "~/server/services/envelope/__tests__/pg-fixture";
import { setupEnvelopeBook } from "~/server/services/envelope/setup.mutation";
import { forUser } from "~/server/services/preview";
import {
	addKeys,
	cleanUpKeys,
	secretOf,
} from "~/server/services/protection/switch-test-support";
import { sweepRecurringAutoPost } from "~/server/services/recurring-auto-post";
import { startDrive } from "../../../packages/device-account/src/drive";
import {
	type ClockMark,
	trustedTime,
} from "../../../packages/device-account/src/server-clock";
import { turnOn } from "../../../packages/device-account/src/switch";
import { bundle } from "../../../packages/device-server/build";
import type * as Bundle from "../../../packages/device-server/src/bundle";
import { loadHere } from "../../../packages/device-server/test/phone";
import { memoryStore } from "../../../packages/device-sync/src";
import { adminDb, fixtureDb } from "../pg-harness";
import {
	accountKeys,
	hostFor,
	type Net,
	openPhone,
	remote,
	stamps,
	timed,
} from "./phone-kit";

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

const ZONE = "America/Argentina/Buenos_Aires";
const HOUR = 3_600_000;
const NOV_10 = Date.parse("2026-11-10T15:00:00.000Z");
const DEC_2 = Date.parse("2026-12-02T15:00:00.000Z");
/** 00:00 on that day in Buenos Aires. */
const day = (iso: string) => new Date(`${iso}T03:00:00.000Z`);

let device: typeof Bundle;
beforeAll(async () => {
	device = loadHere(await bundle());
	vi.useFakeTimers({ toFake: ["Date"], now: NOV_10 });
});
afterAll(async () => {
	vi.useRealTimers();
	await adminDb.exchangeRate.deleteMany({ where: { currency: "ARS" } });
	await cleanUpKeys();
});

/** One row per pair, rewritten in place, as the rate sync keeps it. */
async function rate(value: string) {
	await adminDb.exchangeRate.deleteMany({ where: { currency: "ARS" } });
	for (const [type, rate] of [
		["blue", value],
		["official", "1000"],
	] as const)
		await adminDb.exchangeRate.create({
			data: {
				date: new Date("2026-11-01T00:00:00Z"),
				currency: "ARS",
				type,
				rate,
			},
		});
}

async function person() {
	const s = await seedUser();
	const userId = s.user.id;
	await adminDb.user.update({
		where: { id: userId },
		data: {
			homeCurrency: "ARS",
			defaultCurrency: "ARS",
			timeZone: ZONE,
			defaultRateTypes: { ARS: "blue" },
		},
	});
	await forUser(userId).apply(setupEnvelopeBook, {
		...setupInput(s),
		style: "LIMITS",
		currency: "ARS",
		timeZone: ZONE,
	});
	const book = await adminDb.budgetBook.findFirstOrThrow({
		where: { createdById: userId },
		include: { envelopes: true },
	});
	await adminDb.bookPeriod.updateMany({
		where: { bookId: book.id },
		data: { rateType: "blue" },
	});
	const envelope = (name: string) =>
		book.envelopes.find((e) => e.name === name)?.id as string;
	const template = (
		name: string,
		data: { amount: number; currency: string; due: string } & Record<
			string,
			unknown
		>,
	) => {
		const { due, ...rest } = data;
		return fixtureDb.recurringTemplate.create({
			data: {
				userId,
				name,
				frequency: "MONTHLY",
				nextDueDate: day(due),
				anchorDay: Number(due.slice(-2)),
				autoPay: true,
				amountMode: "FIXED",
				direction: "OUT",
				...rest,
			} as never,
		});
	};
	await template("Rent", {
		amount: 250_000,
		currency: "ARS",
		due: "2026-11-28",
		categoryId: s.rent,
	});
	await template("Salary", {
		amount: 1000,
		currency: "USD",
		due: "2026-11-30",
		direction: "IN",
	});
	await template("Gym", {
		amount: 9000,
		currency: "ARS",
		due: "2026-11-30",
		amountMode: "ASK",
	});
	await fixtureDb.expense.create({
		data: {
			userId,
			title: "Lunch",
			amount: 10,
			currency: "USD",
			date: new Date(NOV_10),
			categoryId: s.dining,
			amountInUSD: 10,
			exchangeRate: 1,
			pricingSource: "MANUAL",
			direction: "OUT",
			entryKind: "STANDARD",
		},
	});
	await fixtureDb.incomeRule.create({
		data: {
			id: randomUUID(),
			bookId: book.id,
			sortOrder: 1,
			name: "Tithe",
			matchKind: "ANY",
			action: "PERCENT",
			value: 10,
			envelopeId: envelope("Dining"),
		},
	});
	return { userId, dining: envelope("Dining"), rent: envelope("Rent") };
}

let ip = 150;
/** Protected on November 10, with a way to get phones of it. */
async function protectedPerson() {
	const who = await person();
	await addKeys(who.userId);
	const headers = { ...(await asMobile(who.userId)), ...ipFor(++ip) };
	const net: Net = { sent: [] };
	const api = remote(() => headers, net);
	const input = {
		userId: who.userId,
		api,
		keys: accountKeys(),
		bundle: device,
	};
	expect(
		await turnOn({
			api,
			timed: { short: timed, long: timed },
			host: await hostFor(input),
			authKey: secretOf(who.userId),
			unsent: async () => 0,
			marker: { get: async () => null, set: async () => {} },
			newKey: () => randomUUID(),
			onProgress: () => {},
			signal: new AbortController().signal,
		}),
	).toEqual({ ok: true });

	/** A phone that pulled the account; `ahead` is how far its clock runs before the server's. */
	async function phone(ahead = 0) {
		const opened = await openPhone({
			...input,
			now: () => Date.now() + ahead,
		});
		let heard: ClockMark | null = null;
		const hear = () => {
			heard = { server: Date.now(), phone: Date.now() + ahead };
		};
		hear();
		const { store, host, warned } = opened;
		const drive = await startDrive({
			store,
			host,
			cache: memoryStore(),
			trustedNow: () => trustedTime(heard, Date.now() + ahead),
			stamps,
			changed: () => {},
			after: async () => {},
		});
		expect((await store.sync()).status).toBe("ok");
		const read = async <T>(route: string, given: unknown = {}): Promise<T> => {
			const outcome = await store.read({
				route: route.split("."),
				input: given,
			});
			if (!outcome.ok) throw new Error(`${route}: ${outcome.error.code}`);
			return outcome.value as T;
		};
		return { ...opened, warned, drive, read, hear };
	}
	return { ...who, net, api, phone };
}

type Phone = Awaited<
	ReturnType<Awaited<ReturnType<typeof protectedPerson>>["phone"]>
>;
type Row = {
	title: string;
	date: string;
	amount: { minor: number; currency: string };
	direction?: string;
};
const listed = async (phone: Phone) =>
	(
		await phone.read<{ items: Row[] }>("expenses.list", {
			limit: 50,
			filter: "range=all",
		})
	).items;
/** Rows of one table as the vault gave them to this phone. */
const confirmed = async (phone: Phone, table: string) =>
	(await phone.cache.entries("record:"))
		.map(([, value]) => JSON.parse(value).p)
		.filter((p) => p?.table === table && p.row)
		.map((p) => p.row as Record<string, unknown>);

interface Answers {
	months: unknown[];
	summary: unknown;
	rows: unknown;
	recurring: unknown;
}
/**
 * The answers without what two accounts never share. An envelope or category
 * is told by its name in place of its id; other ids and the times of writing
 * go. The summary lists its lines by id, so its order says nothing.
 */
function shape({ summary, ...rest }: Answers): unknown {
	const names = new Map<string, string>();
	JSON.stringify(rest.months, (_key, v) => {
		if (typeof v?.id === "string" && typeof v.name === "string")
			names.set(v.id, v.name);
		return v;
	});
	let text = JSON.stringify({ rest, summary });
	for (const [id, name] of names) text = text.replaceAll(id, name);
	const inOrder = (v: unknown): unknown => {
		if (Array.isArray(v))
			return v
				.map(inOrder)
				.sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
		if (v === null || typeof v !== "object") return v;
		return Object.fromEntries(
			Object.entries(v)
				// Which envelope each category is in, by the category's id.
				.map(([k, x]) =>
					k === "links"
						? [k, Object.values(x as object).sort()]
						: [k, inOrder(x)],
				)
				.sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : 1)),
		);
	};
	const all = JSON.parse(text, (key, v) =>
		/(^|[a-z])(id|Id|ids|Ids|At|key)$/.test(key) ? undefined : v,
	);
	return { ...all.rest, summary: inOrder(all.summary) };
}

describe("two phones that open after a month edge", () => {
	it("P28 P29 P30: post, close, fund and run the rules once, as the server does", async () => {
		vi.setSystemTime(NOV_10);
		await rate("1400");
		const plain = await person();
		const w = await protectedPerson();
		const [one, two] = [await w.phone(), await w.phone()];
		const serverHeaders = { ...(await asMobile(plain.userId)), ...ipFor(++ip) };
		const server = remote(() => serverHeaders);
		await server.budget.month({});

		vi.setSystemTime(NOV_10 + 24 * HOUR);
		await rate("1600");
		for (const phone of [one, two]) {
			phone.hear();
			await phone.drive.kick();
		}

		vi.setSystemTime(DEC_2);
		await sweepRecurringAutoPost(new Date());
		const theirs = {
			months: [
				await server.budget.month({ month: 202611 }),
				await server.budget.month({ month: 202612 }),
			],
			summary: await server.budget.monthSummary({ month: 202611 }),
			rows: (await server.expenses.list({ limit: 50, filter: "range=all" }))
				.items,
			recurring: (await server.recurring.list({})).items,
		};

		// Both open with no connection: each does all of it by itself.
		one.hear();
		two.hear();
		w.net.before = () => {
			throw new TypeError("Network request failed");
		};
		for (const phone of [one, two]) {
			await phone.drive.kick();
			expect(phone.drive.status()).toMatchObject({ sync: "offline" });
			expect((await listed(phone)).map((r) => r.title).sort()).toEqual([
				"Lunch",
				"Rent",
				"Salary",
			]);
		}
		w.net.before = undefined;
		await Promise.all([one.drive.kick(), two.drive.kick()]);
		for (const phone of [one, two, one, two]) await phone.drive.kick();

		const three = await w.phone();
		await three.drive.kick();
		for (const phone of [one, two, three]) {
			const mine = {
				months: [
					await phone.read("budget.month", { month: 202611 }),
					await phone.read("budget.month", { month: 202612 }),
				],
				summary: await phone.read("budget.monthSummary", { month: 202611 }),
				rows: await listed(phone),
				recurring: (await phone.read<{ items: unknown[] }>("recurring.list"))
					.items,
			};
			expect(shape(mine)).toEqual(shape(theirs));
			expect(phone.drive.status()).toMatchObject({ sync: "ok", issues: 0 });
		}

		// Once each, on their due dates, and Gym waits for the person.
		const rows = await listed(three);
		expect(
			rows.map((r) => [r.title, r.date.slice(0, 10), r.amount.minor]).sort(),
		).toEqual([
			["Lunch", "2026-11-10", 1000],
			["Rent", "2026-11-28", 25_000_000],
			["Salary", "2026-11-30", 100_000],
		]);
		const closes = await confirmed(three, "MonthClose");
		expect(closes.map((c) => c.month)).toEqual([202611]);

		// 10% of USD 1,000 at 1,600: 160,000 ARS, assigned once.
		const moves = await confirmed(three, "BudgetMovement");
		expect(
			moves
				.filter((m) => m.kind === "RULE")
				.map((m) => [m.toEnvelopeId, m.amount]),
		).toEqual([[w.dining, "160000"]]);
		// December's limits: Rent 500 and Dining 200, funded once.
		const funded = moves.filter(
			(m) => m.kind === "PLAN_FUND" && m.month === 202612,
		);
		expect(new Set(funded.map((m) => m.toEnvelopeId)).size).toBe(funded.length);
		expect(funded.length).toBeGreaterThan(0);

		// Lunch was seen at 1,400 and stays there: 14,000.00.
		const frozen = await confirmed(three, "BudgetRowValue");
		const lunch = rows.find((r) => r.title === "Lunch") as unknown as {
			id: string;
		};
		expect(
			frozen
				.filter((f) => String(f.key).startsWith(lunch.id))
				.map((f) => f.minor),
		).toEqual(["1400000"]);
		expect(one.warned.concat(two.warned)).not.toContain(
			expect.stringContaining("A handler failed"),
		);
	});

	it("P30: a foreign amount shown offline stays as shown when it is sent after the rate moved", async () => {
		vi.setSystemTime(NOV_10);
		await rate("1400");
		const w = await protectedPerson();
		const [one, two] = [await w.phone(), await w.phone()];
		await one.drive.kick();
		const spent = async (phone: Phone) => {
			const month = await phone.read("budget.month", { month: 202611 });
			let found: number | undefined;
			JSON.stringify(month, (_key, v) => {
				if (v?.name === "Dining" && v.spent) found = v.spent.minor;
				return v;
			});
			return found;
		};
		w.net.before = () => {
			throw new TypeError("Network request failed");
		};
		await one.drive.forClient.write({
			key: randomUUID(),
			route: ["expenses", "create"],
			input: {
				title: "Taxi",
				amount: "5",
				currency: "USD",
				date: "2026-11-10",
				categoryId: (await confirmed(one, "EnvelopeCategory")).find(
					(l) => l.envelopeId === w.dining,
				)?.categoryId,
			},
			at: new Date().toISOString(),
			seed: await stamps.seed(),
		});
		await one.drive.kick();
		// USD 15 at 1,400: 21,000.00.
		const shown = await spent(one);
		expect(shown).toBe(2_100_000);

		await rate("1600");
		w.net.before = undefined;
		await one.drive.kick();
		await two.drive.kick();
		expect(await spent(one)).toBe(shown);
		expect(await spent(two)).toBe(shown);
	});
});

it("a payment one phone posted offline is taken back when the other had switched automatic payment off", async () => {
	vi.setSystemTime(NOV_10);
	await rate("1400");
	const w = await protectedPerson();
	const [one, two] = [await w.phone(), await w.phone()];
	const templates = (
		await one.read<{ items: { id: string; title: string }[] }>("recurring.list")
	).items;
	const rent = templates.find((t) => t.title === "Rent")?.id;
	vi.setSystemTime(DEC_2);
	one.hear();
	two.hear();
	w.net.before = () => {
		throw new TypeError("Network request failed");
	};
	await one.drive.kick();
	expect((await listed(one)).map((r) => r.title)).toContain("Rent");
	w.net.before = undefined;
	// Straight to the store: this phone's own round would post it first.
	const off = await two.store.write({
		key: randomUUID(),
		route: ["recurring", "update"],
		input: { id: rent, autoPay: false },
		at: new Date().toISOString(),
		seed: await stamps.seed(),
	});
	expect(off.ok).toBe(true);
	expect((await two.store.sync()).status).toBe("ok");
	for (const phone of [one, two, one]) await phone.drive.kick();
	for (const phone of [one, two]) {
		expect((await listed(phone)).map((r) => r.title).sort()).toEqual([
			"Lunch",
			"Salary",
		]);
		expect(phone.drive.status()).toMatchObject({ sync: "ok", issues: 0 });
	}
});

describe("a phone whose clock runs ahead", () => {
	beforeEach(async () => {
		// November 27, 12:00 in Buenos Aires: Rent is due tomorrow.
		vi.setSystemTime(NOV_10);
		await rate("1400");
	});

	it("P31: posts and closes nothing early, whether it is ahead by hours, by days or was not online since", async () => {
		const w = await protectedPerson();
		vi.setSystemTime(Date.parse("2026-11-27T15:00:00.000Z"));
		for (const ahead of [20 * HOUR, 6 * 24 * HOUR]) {
			const phone = await w.phone(ahead);
			await phone.drive.kick();
			expect((await listed(phone)).map((r) => r.title)).toEqual(["Lunch"]);
			expect(await confirmed(phone, "MonthClose")).toEqual([]);
			expect(phone.drive.status().clock).toBe(
				ahead > 24 * HOUR ? "unsure" : "ok",
			);
			await phone.drive.close();
		}
		// Right clock, but last heard five days ago: it waits for the server.
		const phone = await w.phone();
		vi.setSystemTime(DEC_2);
		await phone.drive.kick();
		expect(phone.drive.status().clock).toBe("unsure");
		expect((await listed(phone)).map((r) => r.title)).toEqual(["Lunch"]);
		phone.hear();
		await phone.drive.kick();
		expect((await listed(phone)).map((r) => r.title).sort()).toEqual([
			"Lunch",
			"Rent",
			"Salary",
		]);
		expect(await confirmed(phone, "MonthClose")).toHaveLength(1);
		await phone.drive.close();
	});
});
