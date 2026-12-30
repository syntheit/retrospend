/**
 * Protection ended, and the server's rows lack something this phone had: a plain
 * expense of that is kept by an ordinary call (packages/device-account,
 * keep-off.ts), here over the real routes and with the server's own figures. What
 * is sent when an answer is lost, step by step: keep-off.test.ts there.
 *
 * The home currency is ARS and its usual rate blue: 1,400 pesos a dollar, and
 * 1,500 once protection is off. The official one is 1,000.
 */
import { randomUUID } from "node:crypto";
import type { PreviewResult } from "@retrospend/api-contract";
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
import { endPeriod } from "../../../packages/device-account/src/end-period";
import {
	dropAllButRefused,
	openSendOn,
} from "../../../packages/device-account/src/send-on";
import type { Issue, Outcome } from "../../../packages/device-sync/src";
import { adminDb, openTransactionsEnded } from "../pg-harness";
import { endsWithProtectionOff } from "../protected-accounts";
import {
	clientOf,
	NOV_10,
	type Phone,
	protectedPerson,
	rate,
	signedIn,
	turnItOff,
	type World,
} from "./due-person";
import { backupOf, type Net, remote, timed } from "./phone-kit";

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

const DAY = "2026-11-10";
const usd = (title: string, amount: string, more: object = {}) => ({
	title,
	amount,
	currency: "USD",
	date: DAY,
	...more,
});
const synced = async (phone: Phone) => {
	await openTransactionsEnded();
	expect(await phone.store.sync()).toMatchObject({ status: "ok" });
	await openTransactionsEnded();
};

/** The person on a phone whose period ended: an ordinary account, and what is left to decide. */
async function ordinary(w: World, phone: Phone) {
	const headers = await signedIn(w.userId);
	const net: Net = { sent: [] };
	const api = remote(() => headers, net);
	const list = () =>
		openSendOn({
			api,
			ordinary: async () => api,
			timed,
			actions: phone.actions,
			now: Date.now,
			newName: () => randomUUID(),
			onProgress: () => {},
		});
	expect(
		await endPeriod({
			api,
			timed,
			store: phone.store,
			isOff: () => true,
			list,
			how: { without: true },
		}),
	).toMatchObject({ ok: true });
	await dropAllButRefused(phone.actions);
	return {
		api,
		net,
		list,
		issues: async () => (await list()).issues(),
		look: async (id: string) => (await list()).preview(id),
		keep: async (id: string) => (await list()).retry(id, "set_aside"),
		undo: async (kept: Outcome) =>
			(await list()).undoKeep((kept as { value: { undo: string } }).value.undo),
	};
}
type Left = Awaited<ReturnType<typeof ordinary>>;

/**
 * `before` is on every phone. What `lost` does on the first `phones` goes with a
 * restore, before the last one hears of it and turns protection off. `waits` is
 * done after that and never uploaded.
 */
async function ended<T, L>(
	{
		before,
		lost,
		waits,
	}: {
		before(w: World, phone: Phone): Promise<T>;
		lost(w: World, phone: Phone, known: T): Promise<L>;
		waits?(w: World, phone: Phone, made: L): Promise<unknown>;
	},
	phones = 1,
) {
	const w = await protectedPerson();
	const mine: [Phone, ...Phone[]] = [await w.phone()];
	const known = await before(w, mine[0]);
	await synced(mine[0]);
	const last = await w.phone();
	const restore = await backupOf(w.userId);
	const made = await lost(w, mine[0], known);
	await synced(mine[0]);
	while (mine.length < phones) mine.push(await w.phone());
	await waits?.(w, mine[0], made);
	await restore({ isTold: true });
	await turnItOff(w, last);
	await openTransactionsEnded();
	await rate("1500");
	const left: Left[] = [];
	for (const phone of mine) left.push(await ordinary(w, phone));
	return { w, known, made, a: left[0] as Left, left };
}
const nothing = async () => undefined;
const choiceIn = async (left: Left) => {
	const [choice, ...more] = (await left.issues()).filter(
		(i): i is Extract<Issue, { kind: "set_aside" }> => i.kind === "set_aside",
	);
	expect(more).toEqual([]);
	return choice as NonNullable<typeof choice>;
};
/** What this month's spending goes by, in pesos of the home currency; undefined when it stays. */
const spentBy = (look: Outcome) => {
	if (!look.ok) throw new Error(look.error.code);
	const { changes } = look.value as PreviewResult;
	const home = changes.find(({ id }) => id === "glance.spent");
	expect(home?.currency ?? "ARS").toBe("ARS");
	return home?.delta.minor;
};
const writes = ({ net }: Left) =>
	net.sent.filter((r) => !r.startsWith("GET ") && !r.endsWith("/preview"));
const rowOf = (id: string) =>
	adminDb.expense.findUnique({
		where: { id },
		select: { amount: true, currency: true, homeAmount: true, rateType: true },
	});
const plain = (row: Awaited<ReturnType<typeof rowOf>>) =>
	row && {
		...row,
		amount: row.amount.toString(),
		homeAmount: row.homeAmount?.toString(),
	};
const create =
	(body: Parameters<World["api"]["expenses"]["create"]>[0]) =>
	async (w: World, phone: Phone) =>
		(await clientOf(w, phone).expenses.create(body)).expense;

describe("an expense the server does not have", () => {
	it("the sheet has the server's figures, Keep makes just that, and Undo lists it again", async () => {
		const { a, made } = await ended({
			before: nothing,
			lost: create(usd("Taxi", "50", { location: "Palermo" })),
		});
		// At 1,400, when it was made.
		expect(made.home).toEqual({ minor: 7_000_000, currency: "ARS" });
		const choice = await choiceIn(a);
		expect(choice).not.toHaveProperty("keeps");
		expect(choice.rows).toMatchObject([{ change: "added", rowId: made.id }]);

		// 50 dollars at the 1,500 of today are 75,000 pesos.
		expect(spentBy(await a.look(choice.id))).toBe(7_500_000);
		expect(writes(a)).toEqual([]);
		expect(await rowOf(made.id)).toBeNull();

		const kept = await a.keep(choice.id);
		expect(kept).toMatchObject({ ok: true });
		expect(await a.issues()).toEqual([]);
		expect(await a.api.expenses.get({ id: made.id })).toMatchObject({
			title: "Taxi",
			amount: { minor: 5000, currency: "USD" },
			home: { minor: 7_500_000, currency: "ARS" },
			rateType: "blue",
			date: DAY,
			location: "Palermo",
		});

		expect(await a.undo(kept)).toEqual({ ok: true, value: null });
		expect(await rowOf(made.id)).toBeNull();
		const again = await choiceIn(a);
		expect(again.id).not.toBe(choice.id);
		// The same call under the key of before would be answered, and make nothing.
		expect(spentBy(await a.look(again.id))).toBe(7_500_000);
		expect(await a.keep(again.id)).toMatchObject({ ok: true });
		expect(plain(await rowOf(made.id))).toMatchObject({ homeAmount: "75000" });
		expect(await a.issues()).toEqual([]);
	});

	it("at another rate than the usual one it keeps that", async () => {
		const { a, made } = await ended({
			before: nothing,
			lost: create(usd("Hotel", "50", { rateType: "official" })),
		});
		const { id } = await choiceIn(a);
		expect(spentBy(await a.look(id))).toBe(5_000_000);
		expect(await a.keep(id)).toMatchObject({ ok: true });
		expect(plain(await rowOf(made.id))).toEqual({
			amount: "50",
			currency: "USD",
			homeAmount: "50000",
			rateType: "official",
		});
	});

	it("an answer that is lost: once in the ledger, and the next Keep says it is done", async () => {
		const { a, made } = await ended({
			before: nothing,
			lost: create(usd("Taxi", "50")),
		});
		const { id } = await choiceIn(a);
		a.net.after = (request) => {
			if (request.method === "POST") throw new TypeError("connection lost");
		};
		await expect(a.keep(id)).rejects.toThrow();
		a.net.after = undefined;
		expect((await choiceIn(a)).id).toBe(id);
		// Nothing changes any more.
		expect(spentBy(await a.look(id))).toBeUndefined();
		expect(await a.keep(id)).toEqual({ ok: true, value: {} });
		expect(writes(a)).toEqual(["POST /api/v1/expenses"]);
		expect(plain(await rowOf(made.id))).toMatchObject({ amount: "50" });
		expect(await a.issues()).toEqual([]);
	});

	it("two phones list the same loss: kept on one, the other finds it done and sends nothing", async () => {
		const { left, made } = await ended(
			{ before: nothing, lost: create(usd("Taxi", "50")) },
			2,
		);
		const [a, b] = left as [Left, Left];
		const [one, two] = [await choiceIn(a), await choiceIn(b)];
		expect(two.id).toBe(one.id);
		expect(await a.keep(one.id)).toMatchObject({ ok: true });
		// B still lists it, and has nothing to add.
		expect(await b.keep(two.id)).toEqual({ ok: true, value: {} });
		expect(await b.issues()).toEqual([]);
		expect(writes(b)).toEqual([]);
		expect(plain(await rowOf(made.id))).toMatchObject({ amount: "50" });
	});

	it("kept on one phone and deleted since: Keep on the other makes it, though the server still has the old answer to that key", async () => {
		const { left, made } = await ended(
			{ before: nothing, lost: create(usd("Taxi", "50")) },
			2,
		);
		const [a, b] = left as [Left, Left];
		const { id } = await choiceIn(a);
		await a.keep(id);
		await a.api.expenses.delete({ params: { id: made.id } });
		expect(await b.keep(id)).toMatchObject({ ok: true });
		expect(plain(await rowOf(made.id))).toMatchObject({ amount: "50" });
	});

	it("kept and changed elsewhere since: the newer one stays, and it is still listed", async () => {
		const { left, made } = await ended(
			{ before: nothing, lost: create(usd("Taxi", "50")) },
			2,
		);
		const [a, b] = left as [Left, Left];
		const { id } = await choiceIn(a);
		await a.keep(id);
		await a.api.expenses.update({ id: made.id, ...usd("Taxi", "60") });
		for (const said of [await b.look(id), await b.keep(id)])
			expect(said).toMatchObject({
				ok: false,
				error: { code: "changed_since" },
			});
		expect(plain(await rowOf(made.id))).toMatchObject({ amount: "60" });
		expect((await choiceIn(b)).id).toBe(id);
	});

	it("its category is gone: refused, still listed, and nothing is written", async () => {
		const { a, made, known } = await ended({
			before: async (w, phone) =>
				(
					await clientOf(w, phone).categories.create({
						name: "Trips",
						color: "teal",
					})
				).id,
			lost: async (w, phone, categoryId) =>
				create(usd("Taxi", "50", { categoryId }))(w, phone),
		});
		await a.api.categories.delete({ id: known });
		const { id } = await choiceIn(a);
		for (const said of [await a.look(id), await a.keep(id)])
			expect(said).toMatchObject({ ok: false, error: { code: "not_found" } });
		expect(await rowOf(made.id)).toBeNull();
		expect((await choiceIn(a)).id).toBe(id);
	});

	/** Taxi, 50 dollars, is lost. Its edit to 60 and then its deletion wait on this phone, each over the version it had. */
	const waiting = () =>
		ended({
			before: nothing,
			lost: create(usd("Taxi", "50")),
			async waits(w, phone, { id, updatedAt }) {
				const mine = clientOf(w, phone).expenses;
				const { expense } = await mine.update({
					...{ id, expectedUpdatedAt: updatedAt },
					...usd("Taxi home", "60"),
				});
				await mine.delete({
					params: { id },
					query: { expectedUpdatedAt: expense.updatedAt },
				});
			},
		});
	/** What waits, by what it does: the list has no order of its own. */
	const waitingIn = async (left: Left) =>
		Object.fromEntries(
			(await left.issues()).flatMap((i) =>
				i.kind === "refused" ? [[String(i.action.route.at(-1)), i.id]] : [],
			),
		);
	const again = async (left: Left, id: string) =>
		(await left.list()).retry(id, "refused");

	it("what waited is not sent with it: Keep does what its sheet says, and its Undo works", async () => {
		const { a, made } = await waiting();
		const { id } = await choiceIn(a);
		expect(spentBy(await a.look(id))).toBe(7_500_000);
		const kept = await a.keep(id);
		expect(kept).toMatchObject({ ok: true });
		expect(writes(a)).toEqual(["POST /api/v1/expenses"]);
		// 50 dollars at 1,500, as the sheet said.
		expect(plain(await rowOf(made.id))).toMatchObject({
			amount: "50",
			homeAmount: "75000",
		});
		expect(Object.keys(await waitingIn(a)).sort()).toEqual([
			"delete",
			"update",
		]);
		expect(await a.undo(kept)).toEqual({ ok: true, value: null });
		expect(await rowOf(made.id)).toBeNull();
		expect(await a.issues()).toHaveLength(3);
	});

	it("Keep, Undo, Keep, and then what waited, each by its own Try again", async () => {
		const { a, made } = await waiting();
		await a.undo(await a.keep((await choiceIn(a)).id));
		const { update: edit = "", delete: deletion = "" } = await waitingIn(a);
		// While the choice is listed it waits.
		expect(await again(a, edit)).toMatchObject({ error: { code: "held" } });
		// Another rate by now: 50 dollars at 1,600 are 80,000 pesos.
		await rate("1600");
		const second = await choiceIn(a);
		expect(spentBy(await a.look(second.id))).toBe(8_000_000);
		expect(await a.keep(second.id)).toMatchObject({ ok: true });
		expect(plain(await rowOf(made.id))).toMatchObject({ homeAmount: "80000" });
		expect(await again(a, edit)).toMatchObject({ ok: true });
		// 60 at the 1,600 it was kept at.
		expect(plain(await rowOf(made.id))).toMatchObject({
			amount: "60",
			homeAmount: "96000",
		});
		expect(await again(a, deletion)).toMatchObject({ ok: true });
		expect(await rowOf(made.id)).toBeNull();
		expect(await a.issues()).toEqual([]);
	});

	it("a server where protection is on again takes nothing", async () => {
		const { a, w, made } = await ended({
			before: nothing,
			lost: create(usd("Taxi", "50")),
		});
		const { id } = await choiceIn(a);
		await adminDb.user.update({
			where: { id: w.userId },
			data: { protectionState: "ON" },
		});
		await expect(a.keep(id)).rejects.toMatchObject({
			code: "protected_account",
		});
		await adminDb.user.update({
			where: { id: w.userId },
			data: { protectionState: "OFF" },
		});
		expect(await rowOf(made.id)).toBeNull();
		expect((await choiceIn(a)).id).toBe(id);
	});
});

describe("a change the server does not have", () => {
	const dinner = create(usd("Dinner", "100"));
	/** Dinner, 100 dollars at 1,400, and what was lost of it. */
	const edited = (to: ReturnType<typeof usd>) =>
		ended({
			before: dinner,
			lost: (w, phone, { id }) =>
				clientOf(w, phone).expenses.update({ id, ...to }),
		});

	it("over what somebody changed on the server since: only the lost field moves, at the rate it was saved with", async () => {
		const { a, known } = await edited(usd("Dinner", "150"));
		const choice = await choiceIn(a);
		expect(choice.rows).toMatchObject([{ change: "edited" }]);
		expect(choice).not.toHaveProperty("keeps");
		await a.api.expenses.update({
			id: known.id,
			...usd("Dinner with Ana", "100", { location: "Boedo" }),
		});
		// From 140,000 to 150 x 1,400 = 210,000 pesos; at 1,500 it would be 225,000.
		expect(spentBy(await a.look(choice.id))).toBe(7_000_000);
		const kept = await a.keep(choice.id);
		expect(kept).toMatchObject({ ok: true });
		expect(await a.api.expenses.get({ id: known.id })).toMatchObject({
			title: "Dinner with Ana",
			location: "Boedo",
			amount: { minor: 15_000, currency: "USD" },
			home: { minor: 21_000_000, currency: "ARS" },
		});
		expect(await a.issues()).toEqual([]);

		expect(await a.undo(kept)).toMatchObject({ ok: true });
		expect(await a.api.expenses.get({ id: known.id })).toMatchObject({
			title: "Dinner with Ana",
			location: "Boedo",
			home: { minor: 14_000_000, currency: "ARS" },
		});
		expect((await choiceIn(a)).rows).toMatchObject([{ change: "edited" }]);
	});

	it("another rate type: only that, and the amount of now", async () => {
		const { a, known } = await edited(
			usd("Dinner", "100", { rateType: "official" }),
		);
		await a.api.expenses.update({ id: known.id, ...usd("Dinner", "120") });
		expect(await a.keep((await choiceIn(a)).id)).toMatchObject({ ok: true });
		expect(plain(await rowOf(known.id))).toEqual({
			amount: "120",
			currency: "USD",
			homeAmount: "120000",
			rateType: "official",
		});
	});

	it("an amount finer than a cent is not rounded by a change of another field", async () => {
		const { a, known } = await ended({
			before: create(usd("Fuel", "10.125")),
			lost: (w, phone, { id }) =>
				clientOf(w, phone).expenses.update({ id, ...usd("Petrol", "10.125") }),
		});
		await a.api.expenses.update({
			id: known.id,
			...usd("Fuel", "20.375", { location: "Boedo" }),
		});
		const { id } = await choiceIn(a);
		// Its answer says 20.38, and nobody can say what it is.
		expect(await a.keep(id)).toMatchObject({
			ok: false,
			error: { code: "cannot_keep" },
		});
		await a.api.expenses.update({
			id: known.id,
			...usd("Fuel", "10.125", { location: "Boedo" }),
		});
		expect(await a.keep(id)).toMatchObject({ ok: true });
		expect(plain(await rowOf(known.id))).toMatchObject({ amount: "10.125" });
		expect(await a.api.expenses.get({ id: known.id })).toMatchObject({
			title: "Petrol",
			location: "Boedo",
		});
	});

	const refusedAs = (code: string) => ({ ok: false, error: { code } });

	it("a newer value of the same field stays: a title", async () => {
		const { a, known } = await edited(usd("Dinner at Pepe", "100"));
		await a.api.expenses.update({
			id: known.id,
			...usd("Dinner with Ana, paid back", "100"),
		});
		const { id } = await choiceIn(a);
		expect(await a.look(id)).toMatchObject(refusedAs("changed_since"));
		expect(await a.keep(id)).toMatchObject(refusedAs("changed_since"));
		expect(await a.api.expenses.get({ id: known.id })).toMatchObject({
			title: "Dinner with Ana, paid back",
		});
		expect((await choiceIn(a)).id).toBe(id);
	});

	it("a newer value of the same field stays: money, though this very Keep wrote the row before, and the server forgot its key", async () => {
		const { a, w, known } = await edited(usd("Dinner", "150"));
		const { id } = await choiceIn(a);
		a.net.after = (request) => {
			if (request.method === "PUT") throw new TypeError("connection lost");
		};
		await expect(a.keep(id)).rejects.toThrow();
		a.net.after = undefined;
		await a.api.expenses.update({ id: known.id, ...usd("Dinner", "175") });
		for (const isForgotten of [false, true]) {
			if (isForgotten)
				await adminDb.idempotencyKey.deleteMany({
					where: { userId: w.userId },
				});
			expect(await a.look(id)).toMatchObject(refusedAs("changed_since"));
			expect(await a.keep(id)).toMatchObject(refusedAs("changed_since"));
		}
		// 175 at the saved 1,400.
		expect(plain(await rowOf(known.id))).toMatchObject({
			amount: "175",
			homeAmount: "245000",
		});
	});

	it("an answer that is lost: the row it wrote is done, not changed since", async () => {
		const { a, known } = await edited(usd("Dinner", "150"));
		const { id } = await choiceIn(a);
		a.net.after = (request) => {
			if (request.method === "PUT") throw new TypeError("connection lost");
		};
		await expect(a.keep(id)).rejects.toThrow();
		a.net.after = undefined;
		expect(spentBy(await a.look(id))).toBeUndefined();
		expect(await a.keep(id)).toEqual({ ok: true, value: {} });
		expect(plain(await rowOf(known.id))).toMatchObject({
			amount: "150",
			homeAmount: "210000",
		});
		expect(await a.issues()).toEqual([]);
	});

	it("an edit finer than a cent is made, and not called done as it reads the same", async () => {
		const { a, known } = await ended({
			before: create(usd("Fuel", "10.12")),
			lost: (w, phone, { id }) =>
				clientOf(w, phone).expenses.update({ id, ...usd("Fuel", "10.125") }),
		});
		// 10.12 x 1,400 = 14,168, and 10.125 x 1,400 = 14,175.
		expect(plain(await rowOf(known.id))).toMatchObject({ homeAmount: "14168" });
		const { id } = await choiceIn(a);
		expect(spentBy(await a.look(id))).toBe(700);
		expect(await a.keep(id)).toMatchObject({ ok: true });
		expect(plain(await rowOf(known.id))).toMatchObject({
			amount: "10.125",
			homeAmount: "14175",
		});
	});

	it("the Undo of an edit brings back every column but the stamp, at another rate type too", async () => {
		const was = { rateType: "official", location: "Salta" };
		const { a, known } = await ended({
			before: create(usd("Hotel", "33.335", was)),
			lost: (w, phone, { id }) =>
				clientOf(w, phone).expenses.update({
					id,
					...usd("Hotel", "50", { rateType: "blue", location: "Jujuy" }),
				}),
		});
		const whole = async () => {
			const { updatedAt: _, ...row } = await adminDb.expense.findUniqueOrThrow({
				where: { id: known.id },
			});
			return JSON.stringify(row);
		};
		const before = await whole();
		const kept = await a.keep((await choiceIn(a)).id);
		expect(await whole()).not.toBe(before);
		expect(await a.undo(kept)).toMatchObject({ ok: true });
		expect(await whole()).toBe(before);
		// And it can be kept once more.
		expect(await a.keep((await choiceIn(a)).id)).toMatchObject({ ok: true });
		expect(plain(await rowOf(known.id))).toMatchObject({ amount: "50" });
	});

	it("in another currency on the server since: refused, as 150 dollars are not 150 pesos", async () => {
		const { a, known } = await edited(usd("Dinner", "150"));
		await a.api.expenses.update({
			id: known.id,
			...usd("Dinner", "100", { currency: "ARS" }),
		});
		expect(await a.keep((await choiceIn(a)).id)).toMatchObject({
			ok: false,
			error: { code: "changed_since" },
		});
		expect(plain(await rowOf(known.id))).toMatchObject({
			amount: "100",
			currency: "ARS",
		});
	});

	it("deleted on the server since: refused, and not made anew", async () => {
		const { a, known } = await edited(usd("Dinner", "150"));
		await a.api.expenses.delete({ params: { id: known.id } });
		expect(await a.keep((await choiceIn(a)).id)).toMatchObject({
			ok: false,
			error: { code: "not_found" },
		});
		expect(await rowOf(known.id)).toBeNull();
	});
});

it("what an ordinary call can't say stays a file: a typed rate, a transfer, a deletion", async () => {
	const { a } = await ended({
		before: async (w, phone) => {
			const mine = clientOf(w, phone);
			const [cash, bank] = [randomUUID(), randomUUID()];
			for (const id of [cash, bank])
				await mine.accounts.create({
					...{ id, name: id.slice(0, 8), type: "CASH" },
					...{ currency: "ARS", balance: "5000" },
				});
			const { expense } = await mine.expenses.create(usd("Old", "5"));
			return { cash, bank, old: expense.id };
		},
		lost: async (w, phone, { cash, bank, old }) => {
			const mine = clientOf(w, phone);
			await mine.expenses.create(usd("Typed", "50", { customRate: "1450" }));
			vi.setSystemTime(NOV_10 + 1000);
			await mine.transfers.create({
				...{ fromAccountId: cash, toAccountId: bank },
				fromAmount: "100",
			});
			vi.setSystemTime(NOV_10 + 2000);
			await mine.expenses.delete({ params: { id: old } });
		},
	});
	const issues = await a.issues();
	expect(issues).toHaveLength(3);
	for (const issue of issues) {
		expect(issue).toMatchObject({ kind: "set_aside", keeps: "export" });
		expect(await a.keep(issue.id)).toMatchObject({
			ok: false,
			error: { code: "cannot_keep" },
		});
	}
	expect(writes(a)).toEqual([]);
});
