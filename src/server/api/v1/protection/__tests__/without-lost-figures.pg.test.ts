/**
 * What an account's figures are after it turned protection off without some
 * rows. Every number is worked out by hand: home ARS, today's blue rate 1,600
 * and official 1,000.
 */
import { randomUUID } from "node:crypto";
import type { WireRecord } from "@retrospend/api-contract/protection-rows";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
	addKeys,
	cleanUpKeys,
} from "~/server/services/protection/switch-test-support";
import { cutLoose } from "../../../../../../packages/device-account/src/without-lost";
import {
	adminDb,
	asMobile,
	call,
	createTestUser,
	fixtureDb,
} from "../../core/__tests__/harness";
import { newPhone, type Phone, protect, stage, turnOff } from "./switch-phone";

vi.setConfig({ testTimeout: 120_000 });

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

const today = new Date(new Date().setUTCHours(0, 0, 0, 0));
let rateIds: string[] = [];
beforeAll(async () => {
	const rates = [
		{ type: "blue", rate: 1600 },
		{ type: "official", rate: 1000 },
	];
	const made = await adminDb.exchangeRate.createManyAndReturn({
		data: rates.map((r) => ({ ...r, currency: "ARS", date: today })),
		select: { id: true },
	});
	rateIds = made.map((r) => r.id);
});
afterAll(async () => {
	await adminDb.exchangeRate.deleteMany({ where: { id: { in: rateIds } } });
	await cleanUpKeys();
});

/** Somebody at home in ARS at the blue rate, with a phone. */
async function person() {
	const { user } = await createTestUser();
	await adminDb.user.update({
		where: { id: user.id },
		data: {
			homeCurrency: "ARS",
			defaultRateTypes: { ARS: "blue" },
			timeZone: "UTC",
		},
	});
	await addKeys(user.id);
	const headers = await asMobile(user.id);
	const send = async (path: string, body: object) => {
		const res = await call(path, {
			method: "POST",
			headers,
			body,
			idempotent: true,
		});
		expect(res.status, await res.clone().text()).toBeLessThan(300);
		return res.json();
	};
	return { userId: user.id, phone: await newPhone(user.id), send };
}

async function read<T>(phone: Phone, path: string): Promise<T> {
	const res = await call(path, { headers: phone.headers });
	expect(res.status).toBe(200);
	return (await res.json()) as T;
}

/** On, and off again without the rows `isLost` names. Answers what went along. */
async function loseAndTurnOff(
	phone: Phone,
	isLost: (record: WireRecord) => boolean,
) {
	const rows = await protect(phone);
	const left = rows.filter((r) => !isLost(r));
	expect(left.length).toBeLessThan(rows.length);
	const cut = cutLoose(left, {
		userId: phone.userId,
		rateTypeOf: () => "blue",
		defaultName: "Everything else",
	});
	await stage(phone, cut.rows);
	const res = await turnOff(phone, cut.rows);
	expect(res.status, await res.text()).toBe(200);
	return cut;
}

type NetWorth = { netWorth: { minor: number; currency: string } };
type Accounts = {
	accounts: { name: string; balance: { minor: number; currency: string } }[];
};
type Month = {
	toAssign: { amount: { minor: number } };
	groups: {
		envelopes: {
			name: string;
			assigned: { minor: number };
			spent: { minor: number };
			left: { minor: number };
		}[];
	}[];
};
const envelopesOf = (month: Month) =>
	Object.fromEntries(
		month.groups
			.flatMap((g) => g.envelopes)
			.map((e) => [
				e.name,
				{
					assigned: e.assigned.minor,
					spent: e.spent.minor,
					left: e.left.minor,
				},
			]),
	);

it("a lost exchange and a lost card payment leave every balance and the net worth as they were", async () => {
	const { phone, send } = await person();
	const open = async (
		name: string,
		type: string,
		currency: string,
		balance: string,
	) => {
		const id = randomUUID();
		await send("/accounts", { id, name, type, currency, balance });
		return id;
	};
	const pesos = await open("Pesos", "CASH", "ARS", "500000");
	const savings = await open("Savings", "CASH", "USD", "1000");
	const card = await open("Card", "LIABILITY_CREDIT_CARD", "ARS", "80000");
	await send("/transfers", {
		fromAccountId: savings,
		toAccountId: pesos,
		fromAmount: "100",
		toAmount: "150000",
	});
	await send("/transfers", {
		fromAccountId: pesos,
		toAccountId: card,
		fromAmount: "30000",
	});

	// 500,000 + 150,000 - 30,000 in pesos, 900 dollars at 1,600, 50,000 owed:
	// 620,000 + 1,440,000 - 50,000. At the official rate it would be 1,470,000.
	const worth = { minor: 201_000_000, currency: "ARS" };
	const balances = {
		Pesos: { minor: 62_000_000, currency: "ARS" },
		Savings: { minor: 90_000, currency: "USD" },
		Card: { minor: 5_000_000, currency: "ARS" },
	};
	const figures = async () => ({
		worth: (await read<NetWorth>(phone, "/accounts/net-worth")).netWorth,
		balances: Object.fromEntries(
			(await read<Accounts>(phone, "/accounts")).accounts.map((a) => [
				a.name,
				a.balance,
			]),
		),
	});
	expect(await figures()).toEqual({ worth, balances });

	const cut = await loseAndTurnOff(phone, (r) => r.table === "Transfer");
	// Both legs of both moves.
	expect(cut.along).toEqual({ AccountLeg: 4 });
	expect(await figures()).toEqual({ worth, balances });
});

/** A budget of one month: Food, Rent and the default envelope. */
async function budget(userId: string) {
	const month = today.getUTCFullYear() * 100 + today.getUTCMonth() + 1;
	const [bookId, food, rent, rest] = Array.from({ length: 4 }, () =>
		randomUUID(),
	) as [string, string, string, string];
	await adminDb.budgetBook.create({
		data: {
			id: bookId,
			currency: "ARS",
			timeZone: "UTC",
			startDate: new Date(
				Date.UTC(today.getUTCFullYear(), today.getUTCMonth()),
			),
			startMonth: month,
			createdById: userId,
			members: { create: { userId } },
			periods: { create: { fromMonth: month, startDay: 1, rateType: "blue" } },
		},
	});
	await fixtureDb.envelope.createMany({
		data: [
			{ id: food, bookId, name: "Food", sortOrder: 0 },
			{ id: rent, bookId, name: "Rent", sortOrder: 1 },
			{ id: rest, bookId, name: "Rest", sortOrder: 2 },
		],
	});
	await adminDb.budgetBook.update({
		where: { id: bookId },
		data: { defaultEnvelopeId: rest },
	});
	const move = (from: string | null, to: string, amount: number) => ({
		id: randomUUID(),
		bookId,
		month,
		fromEnvelopeId: from,
		toEnvelopeId: to,
		amount,
		kind: from ? ("MOVE" as const) : ("ASSIGN" as const),
		actorUserId: userId,
	});
	return { bookId, food, rent, rest, move };
}

it("a lost envelope gives what it held back to Not planned yet, and the others keep theirs", async () => {
	const { userId, phone } = await person();
	const { food, rent, move } = await budget(userId);
	await fixtureDb.expense.create({
		data: {
			userId,
			title: "Salary",
			amount: 1_000_000,
			currency: "ARS",
			date: new Date(),
			amountInUSD: 625,
			exchangeRate: 1600,
			pricingSource: "manual",
			direction: "IN",
			inType: "INCOME",
		},
	});
	await fixtureDb.budgetMovement.createMany({
		data: [
			move(null, food, 200_000),
			move(null, rent, 300_000),
			move(food, rent, 20_000),
		],
	});
	// 1,000,000 - 200,000 - 300,000; Rent 300,000 + 20,000.
	const before = await read<Month>(phone, "/budget/month");
	expect(before.toAssign.amount.minor).toBe(50_000_000);
	expect(envelopesOf(before)).toMatchObject({
		Food: { left: 18_000_000 },
		Rent: { left: 32_000_000 },
	});

	await loseAndTurnOff(
		phone,
		(r) => r.table === "Envelope" && r.row.id === food,
	);
	// 1,000,000 - 300,000 - 20,000: the move's own side of Rent stays.
	const after = await read<Month>(phone, "/budget/month");
	expect(after.toAssign.amount.minor).toBe(68_000_000);
	expect(envelopesOf(after)).toEqual({
		Rent: { assigned: 32_000_000, spent: 0, left: 32_000_000 },
		Rest: { assigned: 0, spent: 0, left: 0 },
	});
});

it("a part of a spread cost still counts in its month when the purchase itself is lost", async () => {
	const { userId, phone, send } = await person();
	await budget(userId);
	// 120,000 over 12 months: 10,000 this month.
	await send("/expenses", {
		title: "Insurance",
		amount: "120000",
		currency: "ARS",
		date: today.toISOString().slice(0, 10),
		amortizeOver: 12,
	});
	const spent = async () =>
		envelopesOf(await read<Month>(phone, "/budget/month")).Rest?.spent;
	expect(await spent()).toBe(1_000_000);
	await loseAndTurnOff(phone, (r) => r.row.isAmortizedParent === true);
	expect(await spent()).toBe(1_000_000);
});

it("a lost default envelope comes back empty under its id, and still takes what has no envelope", async () => {
	const { userId, phone, send } = await person();
	const { rest, bookId } = await budget(userId);
	await send("/expenses", {
		title: "Kiosk",
		amount: "700",
		currency: "ARS",
		date: today.toISOString().slice(0, 10),
	});
	const cut = await loseAndTurnOff(
		phone,
		(r) =>
			(r.table === "Envelope" && r.row.id === rest) ||
			r.table === "BudgetMember" ||
			r.table === "BookPeriod",
	);
	expect([...cut.madeAgain].sort()).toEqual([
		"BookPeriod",
		"BudgetMember",
		"Envelope",
	]);
	expect(
		envelopesOf(await read<Month>(phone, "/budget/month"))["Everything else"],
	).toMatchObject({ spent: 70_000 });
	expect(
		await adminDb.bookPeriod.findMany({
			where: { bookId },
			select: { rateType: true, startDay: true },
		}),
	).toEqual([{ rateType: "blue", startDay: 1 }]);
});
