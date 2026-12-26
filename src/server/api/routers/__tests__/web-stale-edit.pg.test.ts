/**
 * The web's edits over a row that changed since the form read it, on Postgres:
 * nothing of the other change is taken back, in the preview and the save alike,
 * and the refusal carries the code the web looks for. ARS home; an expense of
 * 10 that another device made 20, a split of 90 made 120, an account of 1000
 * that a transfer took 300.25 from (699.75).
 */
import { randomUUID } from "node:crypto";
import { fromMinor } from "@retrospend/domain/money-minor";
import type { TRPCError } from "@trpc/server";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { problemCode } from "~/server/api/error-formatter";
import { appRouter } from "~/server/api/root";
import { createCallerFactory } from "~/server/api/trpc";
import {
	arsUser,
	isoDay,
	seedArsRates,
	TODAY,
} from "~/server/services/accounts/test-fixtures";
import { forUser } from "~/server/services/preview";
import { createTransfer } from "~/server/services/transfers/create.mutation";
import { adminDb, fixtureDb } from "~/test/pg-harness";
import { makeSession } from "~/test/trpc-test-utils";

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));

beforeAll(seedArsRates);

async function setup() {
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
	return { web, userId, categoryId };
}
const refusal = async (work: Promise<unknown>) =>
	problemCode(
		await work.then(
			() => {
				throw new Error("It was not refused");
			},
			(error: TRPCError) => error,
		),
	);

it("an expense: a title from a form of 10 does not take back the 20", async () => {
	const { web, categoryId } = await setup();
	const form = {
		id: randomUUID(),
		title: "Kiosk",
		amount: "10.00",
		currency: "ARS",
		date: isoDay(TODAY),
		categoryId,
	};
	await web.entry.expense.create.save(form);
	const read = async () => {
		const { title, amount, updatedAt } = await web.entry.expense.get({
			id: form.id,
		});
		return { title, amount, stamp: new Date(updatedAt).toISOString() };
	};
	const opened = await read();
	await web.entry.expense.update.save({
		...form,
		amount: "20.00",
		expectedUpdatedAt: opened.stamp,
	});
	const old = {
		...form,
		title: "Newsstand",
		expectedUpdatedAt: opened.stamp,
	};
	const { expense } = web.entry;
	expect(await refusal(expense.update.preview(old))).toBe("expense_changed");
	expect(await refusal(expense.update.save(old))).toBe("expense_changed");
	const now = await read();
	expect(now).toMatchObject({ title: "Kiosk", amount: 20 });
	await expense.update.save({
		...old,
		amount: "20.00",
		expectedUpdatedAt: now.stamp,
	});
	expect(await read()).toMatchObject({ title: "Newsstand", amount: 20 });
});

it("an expense whose old category is gone is a changed one, not one without a category", async () => {
	const { web, userId, categoryId } = await setup();
	const form = {
		id: randomUUID(),
		title: "Kiosk",
		amount: "10.00",
		currency: "ARS",
		date: isoDay(TODAY),
		categoryId,
	};
	await web.entry.expense.create.save(form);
	const { updatedAt } = await web.entry.expense.get({ id: form.id });
	const other = await fixtureDb.category.create({
		data: { userId, name: "Snacks", color: "rose", kind: "EXPENSE" },
	});
	await web.categories.remove({ id: categoryId, targetId: other.id });
	const old = {
		...form,
		expectedUpdatedAt: new Date(updatedAt).toISOString(),
	};
	expect(await refusal(web.entry.expense.update.save(old))).toBe(
		"expense_changed",
	);
});

it("a split: nobody's share goes back with an old form", async () => {
	const { web, userId, categoryId } = await setup();
	const shadow = await adminDb.shadowProfile.create({
		data: { name: "Ana", createdById: userId },
	});
	const me = { participantType: "user" as const, participantId: userId };
	const ana = {
		participantType: "shadow" as const,
		participantId: shadow.id,
	};
	const form = {
		amount: "90.00",
		currency: "ARS",
		description: "Asado",
		categoryId,
		date: isoDay(TODAY),
		notes: null,
		projectId: null,
		paidBy: me,
		splitWith: [me, ana],
		splitMode: "EQUAL" as const,
	};
	const { shared } = web.entry;
	const id = randomUUID();
	await shared.create.save({
		...form,
		id,
		notes: undefined,
		projectId: undefined,
	});
	const read = () => web.sharedTransaction.getById({ id });
	const opened = (await read()).updatedAt.toISOString();
	await shared.update.save({
		...form,
		id,
		amount: "120.00",
		expectedUpdatedAt: opened,
	});
	const old = {
		...form,
		id,
		description: "Asado at home",
		expectedUpdatedAt: opened,
	};
	expect(await refusal(shared.update.preview(old))).toBe("expense_changed");
	expect(await refusal(shared.update.save(old))).toBe("expense_changed");
	const now = await read();
	expect(now).toMatchObject({ description: "Asado", amount: 120 });
	expect(now.splitParticipants.map((p) => p.shareAmount)).toEqual([60, 60]);
});

describe("an account", () => {
	async function twoAccounts(balance = "1000") {
		const { web, userId } = await setup();
		const make = (name: string, amount: string) =>
			fixtureDb.assetAccount.create({
				data: {
					id: randomUUID(),
					userId,
					name,
					type: "CASH",
					currency: "ARS",
					balance: amount,
					isLiquid: true,
				},
			});
		const cash = await make("Cash", balance);
		const bank = await make("Bank", "0");
		const row = async () => {
			const r = await fixtureDb.assetAccount.findUniqueOrThrow({
				where: { id: cash.id },
			});
			return {
				name: r.name,
				balance: r.balance.toFixed(),
				isLiquid: r.isLiquid,
				version: r.version,
			};
		};
		const transfer = (fromAmount: string) =>
			forUser(userId).apply(createTransfer, {
				fromAccountId: cash.id,
				toAccountId: bank.id,
				fromAmount,
			});
		const edit = { id: cash.id, type: "CASH", currency: "ARS" } as const;
		return { web, row, transfer, edit, id: cash.id };
	}

	it("a setting is saved beside a transfer and a rename made since, with every digit of the balance", async () => {
		const { web, row, transfer, edit, id } = await twoAccounts("1000.004");
		const { version } = await row();
		await transfer("300.25");
		await fixtureDb.assetAccount.update({
			where: { id },
			data: { name: "Wallet" },
		});
		await web.wealth.updateAsset({
			...edit,
			isLiquid: false,
			expectedVersion: version,
		});
		expect(await row()).toMatchObject({
			name: "Wallet",
			balance: "699.754",
			isLiquid: false,
		});
		// The same form again: another setting may have changed since.
		expect(
			await refusal(
				web.wealth.updateAsset({
					...edit,
					isLiquid: true,
					expectedVersion: version,
				}),
			),
		).toBe("account_changed");
	});

	it("a typed balance is refused once money moved", async () => {
		const { web, row, transfer, edit } = await twoAccounts();
		await transfer("300.25");
		expect(
			await refusal(
				web.wealth.updateAsset({
					...edit,
					isLiquid: true,
					balance: 1200,
					expectedVersion: 0,
					expectedBalance: "1000",
				}),
			),
		).toBe("account_changed");
		expect((await row()).balance).toBe("699.75");
	});

	it("an Update balance that arrives late does not replace the corrected one", async () => {
		const { web, row, id } = await twoAccounts();
		// Both from one sheet: the 500 got no answer and is still on its way.
		const seen = { assetId: id, expectedVersion: 0, expectedBalance: "1000" };
		await web.wealth.updateAssetBalance({ ...seen, newBalance: 5000 });
		expect(
			await refusal(
				web.wealth.updateAssetBalance({ ...seen, newBalance: 500 }),
			),
		).toBe("account_changed");
		expect((await row()).balance).toBe("5000");
	});

	it("the Undo of Update balance puts back what the update found, not what the page showed", async () => {
		const { web, row, transfer, id } = await twoAccounts();
		// A saved account always has a rate; ARS per dollar here.
		await fixtureDb.assetAccount.update({
			where: { id },
			data: { exchangeRate: "1400" },
		});
		// The page still shows 1000. 1000 - 300.25 = 699.75 is what 1500 replaces.
		await transfer("300.25");
		const { undo } = await web.wealth.updateAssetBalance({
			assetId: id,
			newBalance: 1500,
			exchangeRateType: "blue",
		});
		await web.wealth.accounts.revertBalanceUpdate.save(undo);
		expect((await row()).balance).toBe("699.75");
		const { exchangeRate } = await fixtureDb.assetAccount.findUniqueOrThrow({
			where: { id },
		});
		expect(exchangeRate?.toString()).toBe("1400");
	});

	it("the Undo of Update balance is refused once anything about the account changed, a count that agrees included", async () => {
		const { web, row, transfer, id } = await twoAccounts();
		const count = async (newBalance: number) =>
			(await web.wealth.updateAssetBalance({ assetId: id, newBalance })).undo;
		const { save } = web.wealth.accounts.revertBalanceUpdate;
		const undo = await count(1500);
		await transfer("100");
		await expect(save(undo)).rejects.toMatchObject({ code: "CONFLICT" });
		// 1500 - 100, stated on another device: nothing is missing, no leg is written.
		await count(1400);
		await expect(save(undo)).rejects.toMatchObject({ code: "CONFLICT" });
		expect((await row()).balance).toBe("1400");
		// The stamp of a later write opens nothing for the one before.
		const other = await count(1600);
		await fixtureDb.assetAccount.update({
			where: { id },
			data: { exchangeRateType: "custom", exchangeRate: "1500" },
		});
		await expect(save(other)).rejects.toMatchObject({ code: "CONFLICT" });
	});

	it("the Undo of Update balance waits for a write that holds the account, and is refused after it", async () => {
		const { web, row, id } = await twoAccounts();
		const { undo } = await web.wealth.updateAssetBalance({
			assetId: id,
			newBalance: 1500,
		});
		let release = () => {};
		const released = new Promise<void>((done) => {
			release = done;
		});
		let hold = () => {};
		const held = new Promise<void>((done) => {
			hold = done;
		});
		const other = adminDb.$transaction(
			async (tx) => {
				await tx.$queryRaw`SELECT "id" FROM "asset_account" WHERE "id" = ${id} FOR UPDATE`;
				hold();
				await released;
				await tx.assetAccount.update({
					where: { id },
					data: { balance: "1400" },
				});
			},
			{ timeout: 20_000 },
		);
		await held;
		const undone = web.wealth.accounts.revertBalanceUpdate.save(undo).then(
			() => "done",
			(error: TRPCError) => error.code,
		);
		// Until it waits for the row, which is after a comparison made too early.
		await vi.waitFor(
			async () => {
				const [{ n } = { n: 0 }] = await adminDb.$queryRaw<{ n: number }[]>`
					SELECT count(*)::int AS n FROM pg_stat_activity
					WHERE datname = current_database() AND wait_event_type = 'Lock'`;
				expect(n).toBeGreaterThan(0);
			},
			{ timeout: 10_000 },
		);
		release();
		await other;
		expect(await undone).toBe("CONFLICT");
		expect((await row()).balance).toBe("1400");
	});

	it("one account is read as the Wealth page shows it, and nobody else's", async () => {
		const { web, id } = await twoAccounts("1000.004");
		expect(await web.wealth.accounts.row({ id })).toMatchObject({
			id,
			name: "Cash",
			amount: { minor: 100_000, currency: "ARS" },
			stored: { version: 0, balance: "1000.004" },
		});
		const other = await setup();
		expect(await other.web.wealth.accounts.row({ id })).toBeNull();
	});

	it("the Undo of a new name puts back the one it replaced, and leaves one given since", async () => {
		const { web, row, edit, id } = await twoAccounts();
		const name = (value: string) =>
			fixtureDb.assetAccount.update({ where: { id }, data: { name: value } });
		// The page still shows Cash.
		await name("Wallet");
		const save = () => web.wealth.updateAsset({ ...edit, name: "Purse" });
		const { replaced } = await save();
		expect(replaced).toEqual({ name: "Wallet", balance: "1000" });
		const undo = { ...edit, name: replaced.name, expectedName: "Purse" };
		await web.wealth.updateAsset(undo);
		expect((await row()).name).toBe("Wallet");
		await save();
		await name("Savings");
		await web.wealth.updateAsset(undo);
		expect((await row()).name).toBe("Savings");
	});

	it("a balance under a millionth is taken as plain decimals", async () => {
		const { web, row, edit } = await twoAccounts("0.0000005");
		await web.wealth.updateAsset({
			...edit,
			currency: "ARS",
			balance: 2,
			// As the web writes it: String(5e-7) would be refused.
			expectedBalance: fromMinor({ minor: 50, currency: "BTC" }),
		});
		expect((await row()).balance).toBe("2");
	});
});

it("a recurring expense: a name from an old form does not take back its amount", async () => {
	const { web, categoryId } = await setup();
	const { id } = await web.recurring.create({
		name: "Rent",
		amount: 250_000,
		currency: "ARS",
		categoryId,
		frequency: "MONTHLY",
		nextDueDate: new Date(Date.now() + 10 * 86_400_000),
	});
	const read = () => web.recurring.get({ id });
	const opened = (await read()).updatedAt.toISOString();
	await web.recurring.update({ id, amount: 300_000 });
	const old = {
		id,
		name: "Rent, Palermo",
		amount: 250_000,
		expectedUpdatedAt: opened,
	};
	expect(await refusal(web.recurring.update(old))).toBe("recurring_changed");
	const now = await read();
	expect([now.name, Number(now.amount)]).toEqual(["Rent", 300_000]);
});

it("a new row sent twice under its id is there once, and the second try says why", async () => {
	const { web, categoryId } = await setup();
	const account = {
		id: randomUUID(),
		name: "Cash",
		type: "CASH",
		currency: "ARS",
	} as const;
	await web.wealth.createAsset({ ...account, balance: 500 });
	expect(
		await refusal(web.wealth.createAsset({ ...account, balance: 5000 })),
	).toBe("id_taken");
	const rent = {
		id: randomUUID(),
		name: "Rent",
		amount: 250_000,
		currency: "ARS",
		categoryId,
		frequency: "MONTHLY",
		nextDueDate: new Date(Date.now() + 10 * 86_400_000),
	} as const;
	await web.recurring.create(rent);
	expect(
		await refusal(web.recurring.create({ ...rent, amount: 300_000 })),
	).toBe("id_taken");
	const kiosk = {
		id: randomUUID(),
		title: "Kiosk",
		amount: "30.00",
		currency: "ARS",
		date: isoDay(TODAY),
		categoryId,
	};
	await web.entry.expense.create.save(kiosk);
	expect(
		await refusal(web.entry.expense.create.save({ ...kiosk, amount: "40.00" })),
	).toBe("id_taken");
	expect(await web.entry.expense.get({ id: kiosk.id })).toMatchObject({
		amount: 30,
	});
});

it("a shared expense and a payment sent twice under one id are there once", async () => {
	const { web, userId } = await setup();
	const { id: ana } = await fixtureDb.shadowProfile.create({
		data: { createdById: userId, name: "Ana" },
	});
	const me = { participantType: "user", participantId: userId } as const;
	const her = { participantType: "shadow", participantId: ana } as const;
	// 90,000 split in two: Ana owes 45,000.
	const dinner = {
		id: randomUUID(),
		amount: 90_000,
		currency: "ARS",
		description: "Dinner",
		date: new Date(),
		paidBy: me,
		splitWith: [me, her],
		splitMode: "EQUAL" as const,
	};
	await web.sharedTransaction.create(dinner);
	expect(
		await refusal(web.sharedTransaction.create({ ...dinner, amount: 900_000 })),
	).toBe("id_taken");
	expect(
		await fixtureDb.sharedTransaction.findMany({
			where: { createdById: userId },
			select: { id: true, amount: true },
		}),
	).toMatchObject([{ id: dinner.id }]);

	const payment = {
		id: randomUUID(),
		person: her,
		direction: "incoming",
		currency: "ARS",
	} as const;
	await web.settlement.paymentRecord({ ...payment, amount: "500" });
	expect(
		await refusal(web.settlement.paymentRecord({ ...payment, amount: "5000" })),
	).toBe("id_taken");
	const paid = await fixtureDb.payment.findMany({
		where: { id: payment.id },
	});
	expect(paid.map((p) => p.amount.toFixed())).toEqual(["500"]);
});

it("a custom rate of 1400 reads back as the text it was typed as", async () => {
	const { web, categoryId } = await setup();
	const id = randomUUID();
	await web.entry.expense.create.save({
		id,
		title: "Books",
		amount: "10.00",
		currency: "USD",
		date: isoDay(TODAY),
		categoryId,
		customRate: "1400",
	});
	expect(await web.entry.expense.get({ id })).toMatchObject({
		rateType: "custom",
		rate: "1400",
	});
});
