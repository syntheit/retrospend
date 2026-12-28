/**
 * A few routes over the device database, until packages/device-server runs the
 * real ones: enough of each kind of write (create, replace, delete with an undo
 * copy, transfer, a cap, a job) for the sync core to be tested on. Ids come
 * from the action's seed and times from its clock, as the real ones will.
 */
import { createHash } from "node:crypto";
import { SEALED_MODELS } from "@retrospend/api-contract/protection-inventory";
import type { PrismaClient } from "~prisma";
import type { Handlers, Outcome } from "../src/types";
import { fullRow } from "./fake-db";

type Input = Record<string, unknown>;
interface Call {
	db: PrismaClient;
	input: Input;
	userId: string;
	at: Date;
	id(): string;
}

class Refused extends Error {
	constructor(
		readonly code: string,
		readonly status: number,
	) {
		super(code);
	}
}

const text = (v: unknown) => v as string;
const orNull = (v: unknown) => (v === undefined ? null : (v as string));
const uuid = (from: string) =>
	createHash("sha256")
		.update(from)
		.digest("hex")
		.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*/, "$1-$2-$3-$4-$5");

const fields = (input: Input) => ({
	title: text(input.title),
	amount: text(input.amount),
	currency: text(input.currency),
	date: new Date(`${input.date}T12:00:00.000Z`),
	categoryId: orNull(input.categoryId),
	rateType: orNull(input.rateType),
	location: orNull(input.location),
	description: orNull(input.description),
	excludeFromAnalytics: input.excludeFromAnalytics === true,
});

const token = (op: string, value: Input) => JSON.stringify({ op, value });

async function accountOf(db: PrismaClient, id: unknown) {
	const row = await db.assetAccount.findUnique({ where: { id: text(id) } });
	if (!row) throw new Refused("not_found", 404);
	return row;
}

/** A category an entry is filed under has to be there (category-id-validators.ts). */
const isCategory = async (db: PrismaClient, id: unknown) =>
	(await db.category.findUnique({ where: { id: text(id) } })) !== null;

async function createExpense({ db, input, userId, at, id }: Call) {
	const expenseId = orNull(input.id) ?? id();
	if (await db.expense.findUnique({ where: { id: expenseId } }))
		throw new Refused("id_taken", 409);
	if (input.accountId) await accountOf(db, input.accountId);
	if (input.categoryId && !(await isCategory(db, input.categoryId)))
		throw new Refused("not_found", 404);
	await db.expense.create({
		data: {
			id: expenseId,
			userId,
			...fields(input),
			amountInUSD: "0",
			exchangeRate: "1",
			pricingSource: "test",
			createdAt: at,
			updatedAt: at,
		},
	});
	if (input.accountId)
		await db.accountLeg.create({
			data: {
				id: id(),
				userId,
				accountId: text(input.accountId),
				expenseId,
				currency: text(input.currency),
				amount: `-${input.amount}`,
				date: at,
				source: "INCOME",
				createdAt: at,
			},
		});
	return {
		expense: { id: expenseId },
		undo: token("delete", { id: expenseId }),
	};
}

async function updateExpense({ db, input, at }: Call) {
	const id = text(input.id);
	const row = await db.expense.findUnique({ where: { id } });
	if (!row) throw new Refused("not_found", 404);
	const expected = input.expectedUpdatedAt;
	if (expected && row.updatedAt.toISOString() !== expected)
		throw new Refused("expense_changed", 409);
	if (input.categoryId && !(await isCategory(db, input.categoryId)))
		throw new Refused("not_found", 404);
	await db.expense.update({
		where: { id },
		data: { ...fields(input), updatedAt: at },
	});
	const day = row.date.toISOString().slice(0, 10);
	const before = JSON.parse(JSON.stringify({ ...row, date: day })) as Input;
	return { expense: { id }, undo: token("update", before) };
}

async function removeExpense({ db, userId, at, id: newId }: Call, id: string) {
	const expense = await db.expense.findUnique({ where: { id } });
	if (!expense) throw new Refused("not_found", 404);
	const legs = await db.accountLeg.findMany({ where: { expenseId: id } });
	const stash = await putStash(
		{ db, userId, at, id: newId },
		{ expense, legs },
	);
	await db.accountLeg.deleteMany({ where: { expenseId: id } });
	await db.expense.delete({ where: { id } });
	return token("restore", { stash });
}

/** Keeps what a delete took, as undo-stash.ts does. */
async function putStash(
	{ db, userId, at, id }: Omit<Call, "input">,
	body: object,
): Promise<string> {
	const stash = id();
	await db.idempotencyKey.create({
		data: {
			id: stash,
			userId,
			key: `undo:${stash}`,
			requestHash: "undo-stash",
			responseBody: JSON.parse(JSON.stringify(body)),
			createdAt: at,
			expiresAt: new Date(at.getTime() + 86_400_000),
		},
	});
	return stash;
}
/** And gives it out once, for a day. */
async function takeStash<T>({ db, at }: Call, id: unknown): Promise<T> {
	const where = { id: text(id) };
	const kept = await db.idempotencyKey.findUnique({ where });
	if (!kept || kept.expiresAt <= at) throw new Refused("undo_not_valid", 400);
	await db.idempotencyKey.delete({ where });
	return kept.responseBody as T;
}

/** Deletes a category: what is filed under it stays, with none (merge.mutation.ts and its holders). */
async function removeCategory(call: Call) {
	const { db, input, at } = call;
	const { id } = input.params as { id: string };
	const category = await db.category.findUnique({ where: { id } });
	if (!category) throw new Refused("not_found", 404);
	// A rule that matches it would send money elsewhere (holders-loose.ts).
	const rule = { matchKind: "CATEGORY", matchValue: id } as const;
	if (await db.incomeRule.findFirst({ where: rule }))
		throw new Refused("category_income_rule", 409);
	const [where, data] = [
		{ categoryId: id },
		{ categoryId: null, updatedAt: at },
	];
	const select = { id: true };
	const expenses = await db.expense.findMany({ where, select });
	const templates = await db.recurringTemplate.findMany({ where, select });
	await db.expense.updateMany({ where, data });
	await db.recurringTemplate.updateMany({ where, data });
	const held = { category, expenses, templates, at };
	const stash = await putStash(call, held);
	await db.category.delete({ where: { id } });
	return { id, undo: token("category", { stash }) };
}
/** Takes that back, and files every row again; refused as a whole when one is not as it left them (holder.ts, swapAll). */
async function restoreCategory(call: Call) {
	const { db, input, at } = call;
	const { value } = JSON.parse(text(input.token)) as { value: Input };
	type Held = Record<"expenses" | "templates", { id: string }[]> & {
		category: { id: string };
		at: string;
	};
	const held = await takeStash<Held>(call, value.stash);
	const { id } = held.category;
	if (await isCategory(db, id)) throw new Refused("id_taken", 409);
	await db.category.create({ data: held.category as never });
	const data = { categoryId: id, updatedAt: at };
	const asLeft = (rows: { id: string }[]) => ({
		id: { in: rows.map((r) => r.id) },
		categoryId: null,
		updatedAt: new Date(held.at),
	});
	const [{ count: expenses }, { count: templates }] = [
		await db.expense.updateMany({ where: asLeft(held.expenses), data }),
		await db.recurringTemplate.updateMany({
			where: asLeft(held.templates),
			data,
		}),
	];
	if (expenses !== held.expenses.length || templates !== held.templates.length)
		throw new Refused("undo_not_valid", 409);
	return { id };
}

async function undo(call: Call) {
	const { db, input } = call;
	const { op, value } = JSON.parse(text(input.token)) as {
		op: string;
		value: Input;
	};
	if (op === "delete") {
		const id = text(value.id);
		return { id, redo: await removeExpense(call, id) };
	}
	if (op === "update") {
		const { expense, undo: redo } = await updateExpense({
			...call,
			input: { ...value, expectedUpdatedAt: undefined },
		});
		return { id: expense.id, redo };
	}
	const { expense, legs } = await takeStash<{
		expense: { id: string; categoryId: string | null };
		legs: object[];
	}>(call, value.stash);
	const { categoryId } = expense;
	// Nor is it filed under a category that is gone by then.
	if (categoryId && !(await isCategory(db, categoryId)))
		expense.categoryId = null;
	await db.expense.create({ data: expense as never });
	// The leg of an account that is gone went with it. One that comes back is a
	// new row, as the undo of a deleted income writes it (income/add.mutation.ts).
	for (const leg of legs as { accountId: string }[])
		if (await db.assetAccount.findUnique({ where: { id: leg.accountId } }))
			await db.accountLeg.create({
				data: { ...leg, id: call.id(), createdAt: call.at } as never,
			});
	return { id: expense.id, redo: token("delete", { id: expense.id }) };
}

async function transfer({ db, input, userId, at, id }: Call) {
	const transferId = id();
	const { from, to, amount } = input;
	const [source, target] = [await accountOf(db, from), await accountOf(db, to)];
	await db.transfer.create({
		data: {
			id: transferId,
			userId,
			kind: "TRANSFER",
			date: at,
			fromAccountId: source.id,
			fromAmount: text(amount),
			fromCurrency: source.currency,
			toAccountId: target.id,
			toAmount: text(amount),
			toCurrency: target.currency,
			...(input.counted
				? {
						countedFromUnits: text(input.counted),
						countedToUnits: text(input.counted),
					}
				: {}),
			createdAt: at,
		},
	});
	// What the budget counts already moves first, as the real one does it: the
	// legs then hold it to the balance.
	const counted = Number(input.counted ?? 0);
	for (const [row, by] of [
		[source, -counted],
		[target, counted],
	] as const)
		if (counted)
			await db.assetAccount.update({
				where: { id: row.id },
				data: {
					countedUnits: Math.max(0, Number(row.countedUnits) + by),
					updatedAt: at,
				},
			});
	for (const [row, sign] of [
		[source, "-"],
		[target, ""],
	] as const)
		await db.accountLeg.create({
			data: {
				id: id(),
				userId,
				accountId: row.id,
				transferId,
				currency: row.currency,
				amount: `${sign}${amount}`,
				date: at,
				source: "TRANSFER",
				createdAt: at,
			},
		});
	return { id: transferId };
}

/** What an envelope holds: money in less money out. */
export async function heldIn(db: PrismaClient, envelopeId: string) {
	const sum = async (where: object) =>
		Number(
			(await db.budgetMovement.aggregate({ where, _sum: { amount: true } }))
				._sum.amount ?? 0,
		);
	return (
		(await sum({ toEnvelopeId: envelopeId })) -
		(await sum({ fromEnvelopeId: envelopeId }))
	);
}

/** The person's own budget. */
const bookOf = async (db: PrismaClient): Promise<string> => {
	const book = await db.budgetBook.findFirst({ where: { isPersonal: true } });
	if (!book) throw new Refused("no_book", 409);
	return book.id;
};
async function envelopeOf(db: PrismaClient, id: unknown) {
	const row = await db.envelope.findUnique({ where: { id: text(id) } });
	if (!row) throw new Refused("not_found", 404);
	return row;
}

async function moveMoney({ db, input, userId, at }: Call) {
	const from = text(input.fromEnvelopeId);
	if ((await heldIn(db, from)) < Number(input.amount))
		throw new Refused("not_enough_left", 409);
	const { bookId } = await db.envelope.findUniqueOrThrow({
		where: { id: from },
	});
	await db.budgetMovement.create({
		data: {
			id: text(input.id),
			bookId,
			month: 202612,
			fromEnvelopeId: from,
			toEnvelopeId: text(input.toEnvelopeId),
			amount: text(input.amount),
			kind: "MOVE",
			actorUserId: userId,
			createdAt: at,
		},
	});
	return { id: input.id };
}

/** The job: posts a due template once. The expense's id comes from what is due, not from who posts it. */
async function postDue(call: Call) {
	const { db, input } = call;
	const where = { id: text(input.templateId) };
	const template = await db.recurringTemplate.findUniqueOrThrow({ where });
	const due = template.nextDueDate.toISOString().slice(0, 10);
	if (due !== input.due) return { posted: false };
	const next = new Date(template.nextDueDate);
	next.setUTCMonth(next.getUTCMonth() + 1);
	await createExpense({
		...call,
		input: {
			id: uuid(`${where.id}:${due}`),
			title: template.name,
			amount: template.amount.toFixed(),
			currency: template.currency,
			date: due,
		},
	});
	await db.recurringTemplate.update({
		where,
		data: { nextDueDate: next, updatedAt: call.at },
	});
	return { posted: true };
}

async function updateCategory({ db, input }: Call) {
	const { id, expectedVersion, ...data } = input;
	const where = { id: text(id) };
	const row = await db.category.findUnique({ where });
	if (!row) throw new Refused("not_found", 404);
	if (expectedVersion !== undefined && row.version !== expectedVersion)
		throw new Refused("category_changed", 409);
	await db.category.update({ where, data });
	return { id };
}

async function createAccount({ db, input, userId, at, id }: Call) {
	const accountId = id();
	await db.assetAccount.create({
		data: {
			id: accountId,
			userId,
			name: text(input.name),
			type: input.type === "LIABILITY_LOAN" ? "LIABILITY_LOAN" : "CASH",
			currency: "ARS",
			balance: text(input.balance),
			countedUnits: "0",
			createdAt: at,
			updatedAt: at,
		},
	});
	return { id: accountId };
}

/** A typed balance: the difference is a leg the trigger leaves alone, so the handler writes the account and the day's snapshot. */
async function updateBalance({ db, input, userId, at, id }: Call) {
	const accountId = text(input.id);
	const account = await accountOf(db, accountId);
	const day = new Date(`${at.toISOString().slice(0, 10)}T00:00:00.000Z`);
	const balance = text(input.balance);
	const isOwed = account.type.startsWith("LIABILITY_");
	const more = Number(balance) - Number(account.balance);
	const legId = more === 0 ? null : id();
	// The same figure typed again books nothing (checkpoint.ts).
	if (legId)
		await db.accountLeg.create({
			data: {
				id: legId,
				userId,
				accountId,
				currency: account.currency,
				amount: String(isOwed ? -more : more),
				date: day,
				source: "BALANCE_UPDATE",
				createdAt: at,
			},
		});
	await db.assetAccount.update({
		where: { id: accountId },
		data: { balance, updatedAt: at },
	});
	await record({ db, input, userId, at, id }, account, balance);
	return { id: accountId, undo: token("balance", { accountId, legId }) };
}

/** Writes the day's balance anew, as every edit of an account does. */
async function record(
	{ db, userId, at, id }: Call,
	account: { id: string; currency: string },
	balance: string,
) {
	const day = new Date(`${at.toISOString().slice(0, 10)}T00:00:00.000Z`);
	const accountId = account.id;
	const row = {
		balance,
		balanceInUSD: String(Number(balance) / 10),
		currency: account.currency,
		recordedAt: at,
	};
	await db.assetSnapshot.upsert({
		where: { accountId_date: { accountId, date: day } },
		update: row,
		create: { id: id(), accountId, userId, date: day, ...row },
	});
}

/** Takes a typed balance back (revertBalanceUpdateIn): its leg goes, and the account holds what it did. */
async function undoBalance(call: Call) {
	const { db, input, at } = call;
	const { value } = JSON.parse(text(input.token)) as { value: Input };
	const where = { id: text(value.accountId) };
	const account = await accountOf(db, value.accountId);
	const leg = value.legId
		? await db.accountLeg.findUnique({ where: { id: text(value.legId) } })
		: null;
	if (value.legId && !leg) throw new Refused("undo_not_valid", 400);
	const by = leg ? Number(leg.amount) : 0;
	const isOwed = account.type.startsWith("LIABILITY_");
	const balance = String(Number(account.balance) - (isOwed ? -by : by));
	if (leg) await db.accountLeg.delete({ where: { id: leg.id } });
	const data = { balance, updatedAt: at };
	await db.assetAccount.update({ where, data });
	await record(call, account, balance);
	return { id: account.id };
}

/** Changes what is no balance of an account, and records the day all the same (editAccountIn, closeAccountIn, reopenAccountIn). */
const editAccount =
	(change: (call: Call) => { name?: string; closedAt?: Date | null }) =>
	async (call: Call) => {
		const { db, input, at } = call;
		const where = { id: text(input.id) };
		await accountOf(db, input.id);
		const data = { ...change(call), updatedAt: at };
		const account = await db.assetAccount.update({ where, data });
		const isClosing = data.closedAt instanceof Date;
		await record(call, account, isClosing ? "0" : account.balance.toFixed());
		return { id: account.id };
	};

const ROUTES: Record<string, (call: Call) => Promise<unknown>> = {
	"expenses.create": createExpense,
	"expenses.update": updateExpense,
	"expenses.delete": async (call) => {
		const { id } = call.input.params as { id: string };
		return { id, undo: await removeExpense(call, id) };
	},
	/** Leaves out what it does not find, as the real one does (expense-write/bulk.ts). */
	"expenses.bulkDelete": async (call) => {
		const { ids } = call.input as { ids: string[] };
		const deleted: string[] = [];
		for (const id of ids)
			if (await call.db.expense.findUnique({ where: { id } })) {
				await removeExpense(call, id);
				deleted.push(id);
			}
		if (deleted.length === 0) throw new Refused("bad_request", 400);
		return { deleted, skipped: ids.filter((id) => !deleted.includes(id)) };
	},
	"expenses.undo": undo,
	/** Priced with the newest rate the phone has, which the row keeps. */
	"test.priced": async (call) => {
		const [newest] = await call.db.exchangeRate.findMany({
			orderBy: { date: "desc" },
			take: 1,
		});
		const made = await createExpense(call);
		await call.db.expense.update({
			where: { id: made.expense.id },
			data: { exchangeRate: newest?.rate.toFixed(), updatedAt: call.at },
		});
		return made;
	},
	/** The person's own category on their share of a cost others see too. */
	"test.link": async ({ db, input }) => {
		await db.splitParticipant.update({
			where: { id: text(input.id) },
			data: {
				categoryId: orNull(input.categoryId),
				categorySource: input.categoryId ? "USER" : null,
			},
		});
		return {};
	},
	"test.linked": async ({ db, input }) =>
		(
			await db.splitParticipant.findUniqueOrThrow({
				where: { id: text(input.id) },
			})
		).categoryId,
	"accounts.create": createAccount,
	"accounts.updateBalance": updateBalance,
	"accounts.undoBalance": undoBalance,
	"accounts.update": editAccount(({ input }) => ({ name: text(input.name) })),
	"accounts.close": editAccount(({ at }) => ({ closedAt: at })),
	"accounts.reopen": editAccount(() => ({ closedAt: null })),
	"accounts.delete": async ({ db, input }) => {
		await accountOf(db, input.id);
		await db.assetAccount.delete({ where: { id: text(input.id) } });
		return {};
	},
	"categories.create": async ({ db, input, userId, id }) => {
		const data = { id: id(), userId, name: text(input.name), color: "blue" };
		await db.category.create({ data: { ...data, color: "blue" } });
		return { id: data.id };
	},
	"categories.delete": removeCategory,
	"categories.undo": restoreCategory,
	"transfers.create": transfer,
	"budget.move": moveMoney,
	/** A budget taken back whole, as the undo of its setup does. */
	"budget.remove": async ({ db, input }) => {
		await db.budgetBook.delete({ where: { id: text(input.id) } });
		return {};
	},
	/** A group, then an envelope in it, then that as its main one: each by itself, as a person edits them. */
	"budget.group": async ({ db, input, at, id }) => {
		const stamps = { createdAt: at, updatedAt: at };
		const bookId = await bookOf(db);
		const data = { id: id(), bookId, name: text(input.name), sortOrder: 0 };
		await db.envelopeGroup.create({ data: { ...data, ...stamps } });
		return { id: data.id };
	},
	"budget.envelope": async ({ db, input, at, id }) => {
		const groupId = text(input.groupId);
		if (!(await db.envelopeGroup.findUnique({ where: { id: groupId } })))
			throw new Refused("not_found", 404);
		const stamps = { createdAt: at, updatedAt: at };
		const bookId = await bookOf(db);
		const data = { id: id(), bookId, groupId, name: text(input.name) };
		await db.envelope.create({ data: { ...data, sortOrder: 9, ...stamps } });
		return { id: data.id };
	},
	"budget.main": async ({ db, input, at }) => {
		const envelope = await envelopeOf(db, input.id);
		if (!envelope.groupId) throw new Refused("not_found", 404);
		await db.envelopeGroup.update({
			where: { id: envelope.groupId },
			data: { mainEnvelopeId: envelope.id, updatedAt: at },
		});
		return {};
	},
	/** A limit funds the envelope, and leaves the copy its own undo reads (limits.service.ts). */
	"budget.limit": async ({ db, input, userId, at, id }) => {
		const envelope = await envelopeOf(db, input.id);
		const amount = text(input.amount);
		const movementId = id();
		await db.budgetMovement.create({
			data: {
				id: movementId,
				bookId: envelope.bookId,
				month: 202612,
				toEnvelopeId: envelope.id,
				amount,
				kind: "ASSIGN",
				actorUserId: userId,
				createdAt: at,
			},
		});
		const { targetMode, targetCadence } = envelope;
		const limitUndo = {
			previousTarget: { targetAmount: null, targetMode, targetCadence },
			leftover: null,
			month: 202612,
			scope: "FROM_NOW_ON",
			movementId,
		};
		await db.envelope.update({
			where: { id: envelope.id },
			data: { targetAmount: amount, limitUndo, updatedAt: at },
		});
		return {};
	},
	"budget.name": async ({ db, input, at }) => {
		const { id } = await envelopeOf(db, input.id);
		const data = { name: text(input.name), updatedAt: at };
		await db.envelope.update({ where: { id }, data });
		return {};
	},
	"budget.nameGroup": async ({ db, input, at }) => {
		const data = { name: text(input.name), updatedAt: at };
		await db.envelopeGroup.update({ where: { id: text(input.id) }, data });
		return {};
	},
	/** A new envelope with money in it. */
	"budget.addEnvelope": async ({ db, input, userId, at, id }) => {
		const bookId = text(input.bookId);
		const envelopeId = id();
		const stamps = { createdAt: at, updatedAt: at };
		await db.envelope.create({
			data: { id: envelopeId, bookId, name: "New", sortOrder: 9, ...stamps },
		});
		await db.budgetMovement.create({
			data: {
				id: id(),
				bookId,
				month: 202612,
				toEnvelopeId: envelopeId,
				amount: text(input.amount),
				kind: "ASSIGN",
				actorUserId: userId,
				createdAt: at,
			},
		});
		return { id: envelopeId };
	},
	"categories.update": updateCategory,
	"recurring.post": postDue,
	/** Many rows in one action, for the size of a batch. */
	"imports.confirm": async (call) => {
		const { count, first, note } = call.input as {
			count: number;
			first: string;
			note?: string;
		};
		for (let n = 0; n < count; n++)
			await createExpense({
				...call,
				input: {
					title: `${first} ${n}`,
					amount: "1",
					currency: "ARS",
					date: "2026-12-01",
					description: note,
				},
			});
		return { count };
	},
	/** A write protection keeps on the server: never a personal action. */
	"settings.update": async ({ db, input, userId }) => {
		await db.user.update({
			where: { id: userId },
			data: { homeCurrency: text(input.homeCurrency) },
		});
		return {};
	},
	"expenses.get": async ({ db, input }) => {
		const row = await db.expense.findUnique({ where: { id: text(input.id) } });
		if (!row) throw new Refused("not_found", 404);
		return { title: row.title, amount: row.amount.toFixed() };
	},
	/** The stored row, for a test that needs what a phone shows. */
	"test.expense": async ({ db, input }) => {
		const row = await db.expense.findUnique({ where: { id: text(input.id) } });
		if (!row) throw new Refused("not_found", 404);
		return fullRow("Expense", row);
	},
	"accounts.balance": async ({ db, input }) =>
		(
			await db.assetAccount.findUniqueOrThrow({
				where: { id: text(input.id) },
			})
		).balance.toFixed(),
	/** Every sealed row, for a test of what a phone shows. */
	"test.ledger": async ({ db }) => {
		const tables = db as unknown as Record<
			string,
			{ findMany(): Promise<object[]> } | undefined
		>;
		const all: { table: string; row: object }[] = [];
		for (const table of SEALED_MODELS) {
			const of = tables[`${table[0]?.toLowerCase()}${table.slice(1)}`];
			for (const row of (await of?.findMany()) ?? [])
				all.push({ table, row: fullRow(table, row as never) });
		}
		return all;
	},
	"test.rates": async ({ db }) =>
		(await db.exchangeRate.findMany({ orderBy: { date: "asc" } })).map((r) =>
			r.rate.toFixed(),
		),
	"budget.held": ({ db, input }) => heldIn(db, text(input.id)),
	"boom.now": async ({ db, userId }) => {
		await db.category.deleteMany({ where: { userId } });
		throw new TypeError("a bug in a handler");
	},
};

export const fakeHandlers: Handlers = {
	/** Every balance the write moves, before and after. */
	async preview({ client }, { write }) {
		const balances = async () =>
			new Map(
				(await (client as PrismaClient).assetAccount.findMany()).map((a) => [
					a.id,
					a.balance.toFixed(),
				]),
			);
		const before = await balances();
		const done = await write();
		if (!done.ok) return done;
		const moved = [...(await balances())].flatMap(([id, now]) =>
			before.get(id) === now ? [] : [[id, [before.get(id), now]]],
		);
		return { ok: true, value: { balances: Object.fromEntries(moved) } };
	},
	async checkMove({ client }, { row }) {
		const isFunding = row.kind === "PLAN_FUND" && row.batchId !== null;
		const refuse = (code: string) => ({
			ok: false as const,
			error: {
				code,
				status: 409,
				...((row.kind === "RULE" || isFunding) && {
					data: { madeAgain: true },
				}),
			},
		});
		if (isFunding) return refuse("make_again");
		if (Number(row.month) < 202612) return refuse("month_closed");
		const db = client as PrismaClient;
		const ids = [row.fromEnvelopeId, row.toEnvelopeId].filter(Boolean);
		const where = { id: { in: ids as string[] }, archivedAt: { not: null } };
		if ((await db.envelope.count({ where })) > 0) return refuse("invalid");
		const from = row.fromEnvelopeId as string | null;
		// The app's own undo may take an envelope below zero (checkHandedBack).
		const isShort =
			from &&
			row.kind !== "UNDO" &&
			(await heldIn(client as PrismaClient, from)) < Number(row.amount);
		return isShort ? refuse("not_enough_left") : { ok: true, value: {} };
	},
	async run(db, { route, input, at, seed, userId }): Promise<Outcome> {
		const handler = ROUTES[route.join(".")];
		if (!handler) throw new Error(`No route ${route.join(".")}`);
		let n = 0;
		const client = db.client as PrismaClient;
		try {
			// One transaction, as the services run theirs.
			const value = await client.$transaction((tx) =>
				handler({
					db: tx as PrismaClient,
					input: input as Input,
					userId,
					at: new Date(at),
					id: () => uuid(`${seed}:${n++}`),
				}),
			);
			return { ok: true, value };
		} catch (error) {
			if (!(error instanceof Refused)) throw error;
			const { code, status } = error;
			return { ok: false, error: { code, status } };
		}
	},
};
