/**
 * A direct call can no longer store an entry that Activity over all time (GET
 * /expenses with range=all) cannot answer: a currency that is no code, booked
 * at a typed rate, or a day outside the years the app answers for. That one
 * read failing also kept Advanced protection from turning on. ARS home.
 */
import { randomUUID } from "node:crypto";
import { contract } from "@retrospend/api-contract";
import { beforeAll, expect, it, vi } from "vitest";
import { appRouter } from "~/server/api/root";
import { createCallerFactory } from "~/server/api/trpc";
import {
	asKey,
	call,
	expectBody,
} from "~/server/api/v1/core/__tests__/harness";
import {
	arsUser,
	seedArsRates,
} from "~/server/services/accounts/test-fixtures";
import { fixtureDb } from "~/test/pg-harness";
import { makeSession } from "~/test/trpc-test-utils";

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));

beforeAll(seedArsRates);

it("refuses it on every form of an expense, and all of Activity still answers", async () => {
	const who = await arsUser();
	const userId = who.user.id;
	const web = createCallerFactory(appRouter)({
		session: makeSession({ id: userId }),
		db: who.db,
		headers: new Headers(),
	});
	const { id: categoryId } = await fixtureDb.category.create({
		data: { userId, name: "Food", color: "teal", kind: "EXPENSE" },
	});
	const form = (over: object) => ({
		id: randomUUID(),
		title: "Kiosk",
		amount: "10.00",
		currency: "USD",
		date: "2026-12-20",
		categoryId,
		customRate: "1500",
		...over,
	});
	const old = ({ currency = "USD", date = "2026-12-20" }) => ({
		id: randomUUID(),
		title: "Kiosk",
		amount: 10,
		currency,
		date: new Date(`${date}T03:00:00.000Z`),
		customRate: { base: currency, value: "1500" },
		rateType: "custom",
		categoryId,
	});
	// A code of the app's own list, a coin's and the first and last day pass.
	const good = [
		form({}),
		form({ currency: "BTC", customRate: "90000000" }),
		form({ date: "1900-01-02" }),
		form({ date: "2999-12-30" }),
	];
	for (const entry of good) await web.entry.expense.create.save(entry);
	await web.expense.createExpense(old({}));

	const code = /Pick a currency/;
	const day = /Pick a valid date/;
	const { create, update } = web.entry.expense;
	const edited = { ...good[0], categoryId } as ReturnType<typeof form>;
	const refused: [() => Promise<unknown>, RegExp][] = [
		[() => create.save(form({ currency: "usd" })), code],
		[() => create.save(form({ currency: "US$" })), code],
		[() => create.save(form({ date: "3000-01-01" })), day],
		[() => update.save({ ...edited, currency: "usd" }), code],
		[() => update.save({ ...edited, date: "0026-12-20" }), day],
		[() => web.expense.createExpense(old({ currency: "usd" })), code],
		[() => web.expense.createExpense(old({ date: "+012026-12-20" })), day],
	];
	for (const [write, says] of refused)
		await expect(write()).rejects.toThrow(says);

	const page = await expectBody<{ items: { title: string }[] }>(
		await call("/expenses?limit=200&filter=range%3Dall", {
			headers: await asKey(userId, ["read"]),
		}),
		contract.expenses.list,
	);
	expect(page.items).toHaveLength(good.length + 1);
});
