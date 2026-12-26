/**
 * An entry that names a row this phone cannot read keeps the name through every
 * write that says nothing of it, and through the undo of one that took it away:
 * what the row was, nobody here can say. Only what the person picks takes its
 * place. The real store, database and handlers.
 */
import { randomUUID } from "node:crypto";
import { beforeAll, expect, it, vi } from "vitest";
import { protectedClient } from "../../../packages/device-server/src";
import type { Outcome } from "../../../packages/device-sync/src/types";
import { type World, without } from "./lost-record-support";
import { stamps } from "./phone-kit";
import { on, switchSuite } from "./protection-switch-support";

switchSuite();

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

type Store = World["phone"]["store"];
type Fields = Record<string, unknown>;

const send = async (store: Store, route: string, input: unknown) =>
	store.write({
		key: randomUUID(),
		route: route.split("."),
		input,
		at: new Date().toISOString(),
		seed: await stamps.seed(),
	});
async function write(store: Store, route: string, input: unknown) {
	const outcome = await send(store, route, input);
	expect(outcome.ok || outcome.error, route).toBe(true);
	return (outcome as Extract<Outcome, { ok: true }>).value as Fields;
}

const EXPENSE = {
	title: "Tea",
	amount: "10",
	currency: "ARS",
	date: "2026-10-06",
};
/** Named by what is made below. `other` is never lost. */
const [lost, other, lostIncome] = [randomUUID(), randomUUID(), randomUUID()];
const [one, two, spread] = [randomUUID(), randomUUID(), randomUUID()];
const [posted, income] = [randomUUID(), randomUUID()];
let template = "";
const account = randomUUID();
let w: World;

beforeAll(async () => {
	w = await on();
	const { store } = w.phone;
	const colors = await store.read({
		route: ["categories", "list"],
		input: {},
	});
	const [{ color }] = (colors as unknown as { value: { items: [Fields] } })
		.value.items as [Fields];
	for (const [id, name, kind] of [
		[lost, "Lost", "expense"],
		[other, "Other", "expense"],
		[lostIncome, "Lost income", "income"],
	])
		await write(store, "categories.create", { id, name, kind, color });
	for (const id of [one, two, spread])
		await write(store, "expenses.create", {
			...EXPENSE,
			id,
			categoryId: lost,
			...(id === spread ? { amortizeOver: 3 } : {}),
		});
	const made = await write(store, "recurring.create", {
		name: "Rent",
		amount: "100",
		currency: "ARS",
		categoryId: lost,
		frequency: "MONTHLY",
		nextDueDate: "2026-10-06",
		autoPay: false,
	});
	template = String(made.id);
	await write(store, "recurring.confirm", { id: template, expenseId: posted });
	await write(store, "accounts.create", {
		id: account,
		name: "Pot",
		type: "CASH",
		currency: "ARS",
		balance: "100",
		isLiquid: true,
		inBudget: false,
	});
	await write(store, "income.create", {
		id: income,
		title: "Pay",
		amount: "50",
		currency: "ARS",
		date: "2026-10-06",
		categoryId: lostIncome,
		into: account,
		keep: true,
	});
	// A budget change closes the months that are over, which waits while a record
	// is unread (unread-months.pg.test.ts): done here, with every record there.
	const [link] = (await phone()).all("EnvelopeCategory") as [Fields];
	const envelopeId = String(link.envelopeId);
	await write(store, "budget.updateEnvelope", {
		id: randomUUID(),
		envelopeId,
		expectedVersion: Number(
			(await phone()).stored("Envelope", envelopeId)?.version,
		),
		name: "Household",
	});
	expect((await store.sync()).status).toBe("ok");
}, 240_000);

const phone = (...names: string[]) => without(w, new Set(names));
const noCategory = () => phone(`Category:${lost}`, `Category:${lostIncome}`);

it("an edit that leaves it alone", async () => {
	const { store, stored } = await noCategory();
	await write(store, "expenses.update", { ...EXPENSE, id: one, title: "Mate" });
	expect(stored("Expense", one)).toMatchObject({
		title: "Mate",
		categoryId: lost,
	});
	expect(await store.issues()).toHaveLength(2);
});

it("an edit of a spread expense, for its parts too", async () => {
	const { store, stored, all } = await noCategory();
	const change = { amount: "12", amortizeOver: 4 };
	await write(store, "expenses.update", { ...EXPENSE, id: spread, ...change });
	expect(stored("Expense", spread)).toMatchObject({ categoryId: lost });
	const parts = all("Expense").filter((row) => row.parentId === spread);
	expect(parts.map((row) => row.categoryId)).toEqual(Array(4).fill(lost));
});

it("one the person picks takes its place, and the undo puts it back", async () => {
	const { store, stored } = await noCategory();
	const { undo } = await write(store, "expenses.update", {
		...EXPENSE,
		id: one,
		categoryId: other,
	});
	expect(stored("Expense", one)).toMatchObject({ categoryId: other });
	// The two records, and no word of an edit that wrote over another.
	expect(await store.issues()).toHaveLength(2);
	const { redo } = await write(store, "expenses.undo", { token: undo });
	expect(stored("Expense", one)).toMatchObject({ categoryId: lost });
	await write(store, "expenses.undo", { token: redo });
	expect(stored("Expense", one)).toMatchObject({ categoryId: other });
});

const deleted = async (lostName: () => string) => {
	const { store, stored } = await phone(lostName());
	const { undo } = await write(store, "expenses.delete", {
		params: { id: posted },
		query: {},
	});
	expect(stored("Expense", posted)).toBeUndefined();
	await write(store, "expenses.undo", { token: undo });
	return stored("Expense", posted);
};
it("the undo of a delete, for its category", async () => {
	const row = await deleted(() => `Category:${lost}`);
	expect(row).toMatchObject({ categoryId: lost });
});
it("the undo of a delete, for the recurring expense it came from", async () => {
	const row = await deleted(() => `RecurringTemplate:${template}`);
	expect(row).toMatchObject({ recurringTemplateId: template });
});

it("the undo of a delete of many", async () => {
	const { store, stored } = await noCategory();
	const ids = [one, two, spread];
	const { undo } = await write(store, "expenses.bulkDelete", { ids });
	await write(store, "expenses.undo", { token: undo });
	for (const id of ids)
		expect(stored("Expense", id)).toMatchObject({ categoryId: lost });
});

it("the undo of a move of many", async () => {
	const { store, stored } = await noCategory();
	const ids = [one, two];
	const move = { ids, categoryId: other };
	const { undo } = await write(store, "expenses.bulkCategory", move);
	for (const id of ids)
		expect(stored("Expense", id)).toMatchObject({ categoryId: other });
	await write(store, "expenses.undo", { token: undo });
	for (const id of ids)
		expect(stored("Expense", id)).toMatchObject({ categoryId: lost });
});

it.each([
	["another field", { name: "Flat" }],
	["none, as a form does that shows none", { categoryId: null }],
])("an edit of a recurring expense that says %s", async (_name, change) => {
	const { store, stored } = await noCategory();
	await write(store, "recurring.update", { id: template, ...change });
	expect(stored("RecurringTemplate", template)).toMatchObject({
		...change,
		categoryId: lost,
	});
});

it("what a recurring expense posts", async () => {
	const { store, stored } = await noCategory();
	const expenseId = randomUUID();
	await write(store, "recurring.confirm", { id: template, expenseId });
	expect(stored("Expense", expenseId)).toMatchObject({ categoryId: lost });
});

it("the undo of a delete of a recurring expense", async () => {
	const { store, stored } = await noCategory();
	const { undo } = await write(store, "recurring.delete", { id: template });
	expect(stored("RecurringTemplate", template)).toBeUndefined();
	await write(store, "recurring.undoDelete", { token: undo });
	expect(stored("RecurringTemplate", template)).toMatchObject({
		categoryId: lost,
	});
});

it("the undo of a delete of income, for its category", async () => {
	const { store, stored } = await noCategory();
	const { undo } = await write(store, "income.delete", { id: income });
	await write(store, "income.undo", { token: undo });
	expect(stored("Expense", income)).toMatchObject({ categoryId: lostIncome });
});

it("income in an account nobody can read is not deleted and put back without it", async () => {
	const { store, stored, all } = await phone(`AssetAccount:${account}`);
	const legs = () => all("AccountLeg").filter((l) => l.expenseId === income);
	const before = legs().map((l) => l.accountId);
	expect(before).toEqual([account]);
	const gone = await send(store, "income.delete", { id: income });
	if (gone.ok) {
		const { undo } = gone.value as Fields;
		await send(store, "income.undo", { token: undo });
	}
	expect(stored("Expense", income)).toBeDefined();
	expect(legs().map((l) => l.accountId)).toEqual(before);
});

it("an edit made while it could not be read keeps it once it can be", async () => {
	const { store, actions } = await noCategory();
	const change = { ...EXPENSE, id: one, title: "Later" };
	await write(store, "expenses.update", change);
	const { cache } = w.phone;
	const again = await without(w, new Set(), { cache, actions });
	expect(await again.store.isPartial()).toBe(false);
	await again.store.read({ route: ["expenses", "get"], input: { id: one } });
	expect(again.stored("Expense", one)).toMatchObject({
		title: "Later",
		categoryId: lost,
	});
});

/** The app's client over such a phone. */
const clientOf = (store: Store) =>
	protectedClient(w.input.api, store, { ...stamps, now: () => new Date() });

it("the edit screen is told which it is, and its dry run and save go with it", async () => {
	const { store, stored } = await noCategory();
	const api = clientOf(store);
	expect(await api.expenses.get({ id: one })).toMatchObject({
		categoryId: lost,
		unreadCategory: true,
	});
	const change = { ...EXPENSE, id: one, title: "Seen", categoryId: lost };
	const before = stored("Expense", one);
	await api.expenses.previewUpdate(change);
	expect(stored("Expense", one)).toEqual(before);
	await api.expenses.update(change);
	expect(stored("Expense", one)).toMatchObject({
		title: "Seen",
		categoryId: lost,
	});
	// A category nobody named here is still refused.
	await expect(
		api.expenses.update({ ...change, categoryId: lostIncome }),
	).rejects.toMatchObject({ code: "not_found" });
});

it("an edit of a shared expense, for the person's own category of it", async () => {
	const all = (await phone()).all("SharedTransaction");
	const row = all.find(
		(r) => r.categoryId && r.createdById === w.userId,
	) as Fields;
	const { store, stored } = await phone(`Category:${row.categoryId}`);
	const api = clientOf(store);
	const id = String(row.id);
	const saved = await api["shared-expenses"].get({ id });
	expect(saved.category).toMatchObject({ id: row.categoryId, name: "" });
	const body = {
		id,
		description: "Dinner, again",
		amount: String(row.amount),
		currency: saved.amount.currency,
		date: saved.date,
		paidBy: saved.paidBy,
		splitMode: saved.splitMode,
		...(saved.project ? { projectId: saved.project.id } : {}),
	};
	for (const own of [{}, { categoryId: String(row.categoryId) }]) {
		await api["shared-expenses"].previewUpdate({ ...body, ...own });
		await api["shared-expenses"].update({ ...body, ...own });
		await store.sync();
		expect(stored("SharedTransaction", id)).toMatchObject({
			categoryId: row.categoryId,
		});
	}
	expect((await store.issues()).map((i) => i.kind)).toEqual(["altered"]);
});

it("an envelope that is edited keeps the category, whatever is done to the others", async () => {
	const link = (await phone()).all("EnvelopeCategory")[0] as Fields;
	const { store, all, stored } = await phone(`Category:${link.categoryId}`);
	const envelopeId = String(link.envelopeId);
	const kept = () =>
		all("EnvelopeCategory")
			.filter((row) => row.envelopeId === envelopeId)
			.map((row) => row.categoryId);
	const shown = kept().filter((id) => id !== link.categoryId) as string[];
	await write(store, "budget.updateEnvelope", {
		id: randomUUID(),
		envelopeId,
		expectedVersion: Number(stored("Envelope", envelopeId)?.version),
		categoryIds: [...shown, other],
	});
	expect(kept()).toEqual(expect.arrayContaining([link.categoryId, other]));
});
