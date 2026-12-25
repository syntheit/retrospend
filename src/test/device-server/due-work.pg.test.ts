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
 * On November 11 the rate is rewritten to 1,600, while the phones are closed.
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
import { cleanUpKeys } from "~/server/services/protection/switch-test-support";
import { sweepRecurringAutoPost } from "~/server/services/recurring-auto-post";
import { protectedClient } from "../../../packages/device-server/src";
import { adminDb } from "../pg-harness";
import { endsWithProtectionOff } from "../protected-accounts";
import {
	DEC_2,
	HOUR,
	NOV_10,
	type Phone,
	person,
	protectedPerson,
	rate,
	signedIn,
} from "./due-person";
import { remote, stamps } from "./phone-kit";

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

/** A month's money in, wherever its view has it. */
function moneyIn(view: unknown): unknown {
	let found: unknown;
	JSON.stringify(view, (key, v) => {
		if (key === "moneyIn") found ??= v;
		return v;
	});
	return found;
}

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
	let text = JSON.stringify({
		rest,
		// Which envelope each category is in, without the category's id: a random
		// one may end like the names of the fields that go below.
		summary: JSON.parse(
			JSON.stringify(summary, (key, v) =>
				key === "links" && v ? Object.values(v) : v,
			),
		),
	});
	for (const [id, name] of names) text = text.replaceAll(id, name);
	const inOrder = (v: unknown): unknown => {
		if (Array.isArray(v))
			return v
				.map(inOrder)
				.sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
		if (v === null || typeof v !== "object") return v;
		return Object.fromEntries(
			Object.entries(v)
				.map(([k, x]) => [k, inOrder(x)] as const)
				.sort((a, b) => (a[0] < b[0] ? -1 : 1)),
		);
	};
	const all = JSON.parse(text, (key, v) =>
		/(^|[a-z])(id|Id|ids|Ids|At|key)$/.test(key) ? undefined : v,
	);
	return { ...all.rest, summary: inOrder(all.summary) };
}

describe("P29: two phones that open after a month edge", () => {
	it("P28: post, close, fund and run the rules once, as the server does", async () => {
		vi.setSystemTime(NOV_10);
		await rate("1400");
		const plain = await person();
		const w = await protectedPerson();
		const [one, two] = [await w.phone(), await w.phone()];
		const serverHeaders = await signedIn(plain.userId);
		const server = remote(() => serverHeaders);
		await server.budget.month({});
		for (const phone of [one, two]) await phone.drive.kick();

		vi.setSystemTime(NOV_10 + 24 * HOUR);
		await rate("1600");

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

		// Without the server, what is due waits: the rates here are old.
		w.net.before = () => {
			throw new TypeError("Network request failed");
		};
		for (const phone of [one, two]) {
			await phone.drive.kick();
			expect(phone.drive.status()).toMatchObject({ sync: "offline" });
			expect((await listed(phone)).map((r) => r.title)).toEqual(["Lunch"]);
		}
		// One pulled and did all of it; before its upload, two does the same.
		let raced = false;
		w.net.before = async (request) => {
			if (raced || !request.url.endsWith("/vault/writes")) return;
			raced = true;
			await two.drive.kick();
		};
		await one.drive.kick();
		expect(raced).toBe(true);
		w.net.before = undefined;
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

	it("prices an item at its own day's rate, one the phone never had while it was closed, as the sweep does", async () => {
		vi.setSystemTime(NOV_10);
		await rate("1400");
		const plain = await person();
		const w = await protectedPerson();
		const phone = await w.phone();
		vi.setSystemTime(DEC_2);
		// The day before Salary fell due, and the day after.
		for (const [date, value] of [
			["2026-11-29", "1500"],
			["2026-12-01", "1600"],
		] as const)
			await adminDb.exchangeRate.create({
				data: {
					date: new Date(`${date}T00:00:00Z`),
					currency: "ARS",
					type: "blue",
					rate: value,
				},
			});
		await sweepRecurringAutoPost(new Date());
		const serverHeaders = await signedIn(plain.userId);
		const month = { month: 202611 };
		const theirs = await remote(() => serverHeaders).budget.month(month);
		await phone.drive.kick();
		const mine = await phone.read("budget.month", month);
		// USD 1,000 at 1,500: 1,500,000.00.
		expect(moneyIn(theirs)).toEqual({ currency: "ARS", minor: 150_000_000 });
		expect(moneyIn(mine)).toEqual(moneyIn(theirs));
	});

	it("a change made while the new rates are fetched does not let what is due go at the old one", async () => {
		vi.setSystemTime(NOV_10);
		await rate("1400");
		const plain = await person();
		const w = await protectedPerson();
		const phone = await w.phone();
		await phone.drive.kick();
		const add = async (title: string) =>
			phone.drive.forClient.write({
				key: randomUUID(),
				route: ["expenses", "create"],
				input: { title, amount: "100", currency: "ARS", date: "2026-11-10" },
				at: new Date().toISOString(),
				seed: await stamps.seed(),
			});
		w.net.before = () => {
			throw new TypeError("Network request failed");
		};
		await add("Coffee, offline");
		await phone.drive.kick();

		vi.setSystemTime(DEC_2);
		await rate("1600");
		await sweepRecurringAutoPost(new Date());
		let isMade = false;
		w.net.before = async (request) => {
			if (isMade || !request.url.includes("/rates/daily")) return;
			isMade = true;
			await add("Tea, while it syncs");
		};
		await phone.drive.kick();
		expect(isMade).toBe(true);
		for (let i = 0; i < 4; i++) await phone.drive.kick();

		const month = { month: 202611 };
		const headers = await signedIn(plain.userId);
		const theirs = await remote(() => headers).budget.month(month);
		// USD 1,000 at 1,600: 1,600,000.00.
		expect(moneyIn(theirs)).toEqual({ currency: "ARS", minor: 160_000_000 });
		expect(moneyIn(await phone.read("budget.month", month))).toEqual(
			moneyIn(theirs),
		);
	});

	it("rates that cannot be fetched for an hour hold back what is due, which is then booked once, at the right rate and on its own date", async () => {
		vi.setSystemTime(NOV_10);
		await rate("1400");
		const w = await protectedPerson();
		const phone = await w.phone();
		await phone.drive.kick();
		vi.setSystemTime(DEC_2);
		await rate("1600");
		let asked = 0;
		w.net.before = (request) => {
			if (!request.url.includes("/rates/daily")) return;
			asked++;
			throw new TypeError("Network request failed");
		};
		for (let i = 0; i < 5; i++) {
			await phone.drive.kick();
			expect((await listed(phone)).map((r) => r.title)).toEqual(["Lunch"]);
		}
		expect(asked).toBeGreaterThanOrEqual(5);
		expect(phone.drive.status().sync).not.toBe("syncing");

		w.net.before = undefined;
		for (let i = 0; i < 3; i++) await phone.drive.wake();
		const salary = (await listed(phone)).filter((r) => r.title === "Salary");
		expect(salary.map((r) => [r.date.slice(0, 10), r.amount.minor])).toEqual([
			["2026-11-30", 100_000],
		]);
		expect(
			moneyIn(await phone.read("budget.month", { month: 202611 })),
		).toEqual({ currency: "ARS", minor: 160_000_000 });
	});

	// The new rates wait for as long as the change does, and that cannot be sent
	// over a head nobody can read.
	it("a change that cannot be sent holds back what is due, rather than let it go at the old rate", async () => {
		vi.setSystemTime(NOV_10);
		await rate("1400");
		const w = await protectedPerson();
		const phone = await w.phone();
		await phone.drive.kick();
		const { head } = JSON.parse((await phone.actions.get("vault")) ?? "{}");
		await adminDb.$executeRaw`
			UPDATE "vault_record" SET "version" = "version" + 1,
				"ciphertext" = set_byte("ciphertext", length("ciphertext") - 1, 255 - get_byte("ciphertext", length("ciphertext") - 1))
			WHERE "id" = ${head} AND "userId" = ${w.userId}`;
		await phone.store.write({
			key: randomUUID(),
			route: ["expenses", "create"],
			input: {
				title: "Coffee",
				amount: "100",
				currency: "ARS",
				date: "2026-11-10",
			},
			at: new Date().toISOString(),
			seed: await stamps.seed(),
		});
		vi.setSystemTime(DEC_2);
		await rate("1600");
		for (let i = 0; i < 4; i++) await phone.drive.kick();
		await phone.drive.close();
		expect(phone.drive.status().sync).not.toBe("syncing");
		expect((await listed(phone)).map((r) => r.title)).not.toContain("Salary");
	});

	// In the second only the write freezes: the month of the last pull is over,
	// so the budget read freezes nothing, and the home currency is not the
	// budget's, so no value in the budget's currency was saved with the row.
	it.each([
		// Lunch and the taxi, USD 15 at 1,400: 21,000.00.
		["at home in the budget's currency", "ARS", NOV_10, 202611, 2_100_000],
		// The taxi alone, USD 5 at 1,400: 7,000.00.
		["abroad after that month ended", "USD", DEC_2, 202612, 700_000],
	])(
		"P30: a foreign amount shown offline %s stays as shown when it is sent after the rate moved",
		async (_, home, at, month, expected) => {
			vi.setSystemTime(NOV_10);
			await rate("1400");
			const w = await protectedPerson();
			const [one, two] = [await w.phone(), await w.phone()];
			if (home !== "ARS") {
				// As the app changes it: the server has the column, the phone the rest.
				await protectedClient(w.api, one.drive.forClient, {
					...stamps,
					now: () => new Date(),
				}).settings.update({ homeCurrency: home });
			}
			await one.drive.kick();
			await two.drive.kick();
			const spent = async (phone: Phone) => {
				// As the app's client reads it.
				const outcome = await phone.drive.forClient.read({
					route: ["budget", "month"],
					input: { month },
				});
				let found: number | undefined;
				JSON.stringify(outcome.ok ? outcome.value : null, (_key, v) => {
					if (v?.name === "Dining" && v.spent) found = v.spent.minor;
					return v;
				});
				return found;
			};
			w.net.before = () => {
				throw new TypeError("Network request failed");
			};
			vi.setSystemTime(at);
			await one.drive.forClient.write({
				key: randomUUID(),
				route: ["expenses", "create"],
				input: {
					title: "Taxi",
					amount: "5",
					currency: "USD",
					date: new Date(at).toISOString().slice(0, 10),
					categoryId: (await confirmed(one, "EnvelopeCategory")).find(
						(l) => l.envelopeId === w.dining,
					)?.categoryId,
				},
				at: new Date().toISOString(),
				seed: await stamps.seed(),
			});
			await one.drive.kick();
			const shown = await spent(one);
			expect(shown).toBe(expected);

			await rate("1600");
			w.net.before = undefined;
			await one.drive.kick();
			await two.drive.kick();
			expect(await spent(one)).toBe(shown);
			expect(await spent(two)).toBe(shown);
		},
	);
});

it("a payment one phone was about to send is taken back when the other had switched automatic payment off", async () => {
	vi.setSystemTime(NOV_10);
	await rate("1400");
	const w = await protectedPerson();
	const [one, two] = [await w.phone(), await w.phone()];
	const templates = (
		await one.read<{ items: { id: string; title: string }[] }>("recurring.list")
	).items;
	const rent = templates.find((t) => t.title === "Rent")?.id;
	vi.setSystemTime(DEC_2);
	let posted: string[] = [];
	w.net.before = async (request) => {
		if (posted.length > 0 || !request.url.endsWith("/vault/writes")) return;
		posted = (await listed(one)).map((r) => r.title);
		// Straight to the store: this phone's own round would post it too.
		const off = await two.store.write({
			key: randomUUID(),
			route: ["recurring", "update"],
			input: { id: rent, autoPay: false },
			at: new Date().toISOString(),
			seed: await stamps.seed(),
		});
		expect(off.ok).toBe(true);
		expect((await two.store.sync()).status).toBe("ok");
	};
	await one.drive.kick();
	expect(posted).toContain("Rent");
	w.net.before = undefined;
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

	it("P31: posts and closes nothing early, however far ahead it is and whenever it was set, and nothing without the server", async () => {
		const w = await protectedPerson();
		vi.setSystemTime(Date.parse("2026-11-27T15:00:00.000Z"));
		const quiet = async (phone: Phone) => {
			await phone.drive.kick();
			expect((await listed(phone)).map((r) => r.title)).toEqual(["Lunch"]);
			expect(await confirmed(phone, "MonthClose")).toEqual([]);
		};
		for (const ahead of [20 * HOUR, 6 * 24 * HOUR]) {
			const phone = await w.phone(ahead);
			await quiet(phone);
			await phone.drive.close();
		}
		// A server that names no time: the phone's clock does not stand in.
		const untold = await w.phone(20 * HOUR, { namesTime: false });
		await quiet(untold);
		await untold.drive.close();
		// Heard on time, and set 20 hours ahead since: Rent looks due.
		const moved = await w.phone();
		await quiet(moved);
		moved.setClock(20 * HOUR);
		await quiet(moved);
		w.net.before = () => {
			throw new TypeError("Network request failed");
		};
		await quiet(moved);
		// The day came, but the server cannot be asked.
		vi.setSystemTime(DEC_2);
		await quiet(moved);
		w.net.before = undefined;
		await moved.drive.kick();
		expect((await listed(moved)).map((r) => r.title).sort()).toEqual([
			"Lunch",
			"Rent",
			"Salary",
		]);
		expect(await confirmed(moved, "MonthClose")).toHaveLength(1);
		await moved.drive.close();
	});
});
