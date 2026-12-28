import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma, type PrismaClient } from "~prisma";
import { deviceAccess } from "./client";
import { createDeviceDb, type DeviceDb, fullRow, LEAST_TIMEOUT_MS } from "./db";
import { put } from "./triggers";

let db: DeviceDb;
let client: PrismaClient;

beforeEach(async () => {
	db = createDeviceDb();
	client = db.client as unknown as PrismaClient;
	await client.user.create({
		data: { id: "me", name: "Me", username: "me", email: "me@example.invalid" },
	});
	await client.assetAccount.create({
		data: {
			id: "bank",
			userId: "me",
			name: "Bank",
			type: "CASH",
			currency: "USD",
			balance: "100",
		},
	});
});

const leg = (id: string, amount: string) => ({
	id,
	userId: "me",
	accountId: "bank",
	currency: "USD",
	amount,
	date: new Date("2026-01-02T00:00:00Z"),
	source: "BALANCE_UPDATE" as const,
});
const book = (id: string, isPersonal = true) => ({
	id,
	isPersonal,
	currency: "USD",
	style: "FLEX" as const,
	timeZone: "UTC",
	startDate: new Date("2026-01-01T00:00:00Z"),
	startMonth: 202601,
	createdById: "me",
});
const expense = (id: string, amount = "10") => ({
	id,
	userId: "me",
	title: id,
	amount,
	currency: "USD",
	date: new Date("2026-03-15T12:00:00Z"),
	amountInUSD: amount,
	exchangeRate: "1",
	pricingSource: "manual",
});

describe("begin, commit and roll back", () => {
	it("names every changed row once, the ones a trigger moved included", async () => {
		await client.expense.create({ data: expense("pay") });
		const tx = db.begin();
		await client.accountLeg.create({
			data: { ...leg("l1", "25.5"), source: "INCOME", expenseId: "pay" },
		});
		const changes = db.changesSince(tx);
		expect(changes.map((c) => [c.table, c.id])).toEqual([
			["AssetAccount", "bank"],
			["AccountLeg", "l1"],
		]);
		expect(changes[0]?.before?.balance).toBe("100");
		expect(changes[0]?.after?.balance).toBe("125.5");
		expect(changes[1]?.before).toBeNull();
	});

	it("puts everything back on a rollback", async () => {
		const tx = db.begin();
		await client.expense.create({ data: expense("e1") });
		await client.assetAccount.delete({ where: { id: "bank" } });
		tx.rollback();
		expect(await client.expense.count()).toBe(0);
		expect(await client.assetAccount.count()).toBe(1);
		expect(() => db.changesSince(tx)).toThrow("ended");
	});

	it("leaves out a row that was changed and put back", async () => {
		const tx = db.begin();
		await client.userPageSetting.create({
			data: { id: "s", userId: "me", page: "WEALTH", settings: {} },
		});
		await client.userPageSetting.delete({ where: { id: "s" } });
		expect(db.changesSince(tx)).toEqual([]);
		tx.commit();
	});

	it("says what a delete took with it", async () => {
		await client.budgetBook.create({ data: book("b") });
		await client.bookPeriod.create({
			data: {
				id: "p",
				bookId: "b",
				fromMonth: 202601,
				startDay: 1,
				rateType: "official",
			},
		});
		const tx = db.begin();
		await client.budgetBook.delete({ where: { id: "b" } });
		expect(db.changesSince(tx).map((c) => [c.table, c.id, c.after])).toEqual([
			["BudgetBook", "b", null],
			["BookPeriod", "p", null],
		]);
	});

	it("refuses to begin or load inside a transaction", async () => {
		await client.$transaction(async () => {
			expect(() => db.begin()).toThrow("while a transaction is open");
			expect(() => db.load([])).not.toThrow();
			expect(() => db.unload([{ table: "Expense", id: "x" }])).toThrow(
				"while a transaction is open",
			);
		});
	});

	it("keeps a snapshot apart from rows loaded after it", async () => {
		const row = await client.assetAccount.findUniqueOrThrow({
			where: { id: "bank" },
		});
		const tx = db.begin();
		db.load([fullRow("AssetAccount", { ...row, name: "Other" })]);
		tx.rollback();
		expect((await client.assetAccount.findFirst())?.name).toBe("Bank");
	});
});

describe("load", () => {
	it("takes back what changesSince gave, to the last column", async () => {
		const tx = db.begin();
		await client.expense.create({
			data: { ...expense("e1", "1.10"), importFingerprint: null },
		});
		const [change] = db.changesSince(tx);
		const other = createDeviceDb();
		other.load([{ table: "Expense", id: "e1", row: change?.after ?? {} }]);
		const held = await (
			other.client as unknown as PrismaClient
		).expense.findMany();
		expect(held.map((r) => fullRow("Expense", r).row)).toEqual([change?.after]);
	});

	it("runs no trigger and needs no parent", async () => {
		const row = fullRow("AccountLeg", {
			...leg("l1", "5"),
			homeAmount: null,
			homeCurrency: null,
			transferId: null,
			expenseId: null,
			accountId: "bank",
			amount: new Prisma.Decimal("5"),
			countedUnits: new Prisma.Decimal(0),
			createdAt: new Date(0),
		});
		db.load([row]);
		expect(String((await client.assetAccount.findFirst())?.balance)).toBe(
			"100",
		);
	});

	it("refuses a row with a column missing", () => {
		expect(() =>
			db.load([{ table: "Budget", id: "x", row: { id: "x" } }]),
		).toThrow("has no amount");
	});
});

describe("transactions", () => {
	it("undoes a failed one and runs two one after the other", async () => {
		const failed = client.$transaction(async (tx) => {
			await tx.expense.create({ data: expense("e1") });
			throw new Error("no");
		});
		const second = client.$transaction((tx) => tx.expense.count());
		await expect(failed).rejects.toThrow("no");
		expect(await second).toBe(0);
	});

	it("shows its writes to nobody else before it ends", async () => {
		await client.$transaction(async (tx) => {
			await tx.expense.create({ data: expense("e1") });
			expect(await tx.expense.count()).toBe(1);
			expect(await client.expense.count()).toBe(0);
		});
		expect(await client.expense.count()).toBe(1);
	});

	it("leaves nothing of a statement that fails half way", async () => {
		await expect(
			client.expense.createMany({ data: [expense("a"), expense("a")] }),
		).rejects.toMatchObject({ code: "P2002" });
		expect(await client.expense.count()).toBe(0);
	});
});

describe("a transaction inside a transaction", () => {
	afterEach(() => vi.useRealTimers());

	it("throws at once on the open one's client", async () => {
		await client.$transaction(async (tx) => {
			const nested = tx as unknown as PrismaClient;
			expect(() => nested.$transaction(async () => 1)).toThrow(
				"a transaction inside a transaction",
			);
		});
	});

	it("waits its turn on the outer client, and runs once the first throws", async () => {
		const order: string[] = [];
		let second: Promise<unknown> | undefined;
		const first = client.$transaction(async (tx) => {
			second = client.$transaction(async (later) => {
				order.push(`second sees ${await later.expense.count()}`);
			});
			await tx.expense.create({ data: expense("e") });
			await new Promise((done) => setTimeout(done, 5));
			order.push("first ends");
			throw new Error("no");
		});
		await expect(first).rejects.toThrow("no");
		await second;
		expect(order).toEqual(["first ends", "second sees 0"]);
	});

	it("ends one that waits for itself, drops its writes and lets the next go", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		let late: Promise<unknown> | undefined;
		const stuck = client.$transaction(async (tx) => {
			await tx.expense.create({ data: expense("e") });
			await client.$transaction(async () => {});
			late = tx.expense.create({ data: expense("late") });
			await late;
		});
		const refused = expect(stuck).rejects.toMatchObject({ code: "P2028" });
		await vi.advanceTimersByTimeAsync(LEAST_TIMEOUT_MS);
		await refused;
		expect(await client.$transaction((tx) => tx.expense.count())).toBe(0);
		// The work goes on after its transaction ended, and cannot write.
		await expect(late).rejects.toMatchObject({ code: "P2028" });
		expect(await client.expense.count()).toBe(0);
		expect(() => db.begin()).not.toThrow();
	});
});

describe("decimals", () => {
	it("are kept at the column's scale, ties away from zero, and fit the wire form", async () => {
		const tx = db.begin();
		await client.expense.create({
			data: {
				...expense("e", "0.123456785"),
				amountInUSD: "0.125",
				exchangeRate: "1.0000005",
			},
		});
		await client.accountLeg.create({ data: leg("l", "-0.123456785") });
		const after = db.changesSince(tx).map((c) => c.after);
		expect(after.find((r) => r?.title === "e")).toMatchObject({
			amount: "0.12345679",
			amountInUSD: "0.13",
			exchangeRate: "1.000001",
		});
		expect(after.find((r) => r?.source === "BALANCE_UPDATE")?.amount).toBe(
			"-0.12345679",
		);
	});

	it("stay at the scale when a statement adds to them", async () => {
		const tx = db.begin();
		await client.assetAccount.update({
			where: { id: "bank" },
			data: { balance: { increment: "0.123456785" } },
		});
		expect(db.changesSince(tx)[0]?.after?.balance).toBe("100.12345679");
	});

	it("that do not fit are refused", async () => {
		await expect(
			client.expense.create({ data: expense("e", "100000000000") }),
		).rejects.toMatchObject({ code: "P2020" });
	});
});

describe("what Postgres refuses", () => {
	it("a CHECK", async () => {
		await expect(
			client.expense.create({ data: expense("a", "0") }),
		).rejects.toMatchObject({
			code: "P2004",
			meta: { constraint: "expense_amount_positive" },
		});
	});

	it("a second row under a partial unique key, only where it applies", async () => {
		await client.budgetBook.create({ data: book("a") });
		await client.budgetBook.create({ data: book("b", false) });
		await expect(
			client.budgetBook.create({ data: book("c") }),
		).rejects.toMatchObject({ code: "P2002" });
	});

	it("a row whose parent is not there", async () => {
		await expect(
			client.accountLeg.create({
				data: { ...leg("l", "1"), accountId: "none" },
			}),
		).rejects.toMatchObject({ code: "P2003" });
	});

	it("SQL, which has a twin instead", async () => {
		await expect(client.$queryRaw`SELECT 1`).rejects.toThrow(".device.ts");
	});
});

describe("triggers", () => {
	it("moves a stamp that would repeat", async () => {
		const at = new Date("2026-05-05T00:00:00Z");
		await client.expense.create({ data: { ...expense("e"), updatedAt: at } });
		const { updatedAt } = await client.expense.update({
			where: { id: "e" },
			data: { title: "x", updatedAt: at },
		});
		expect(updatedAt.getTime()).toBe(at.getTime() + 1);
	});

	it("takes a write without a stamp of a JSON value that changed inside", async () => {
		await client.budgetBook.create({ data: book("b") });
		const write = (leftProjects: object) =>
			client.$transaction(async (tx) =>
				deviceAccess(tx).write((view) => {
					const row = view.table("BudgetBook").rows.get("b");
					if (row)
						view.statement(() =>
							put(view, "BudgetBook", row, { leftProjects }),
						);
				}),
			);
		const read = () =>
			client.budgetBook.findUniqueOrThrow({
				where: { id: "b" },
				select: { leftProjects: true, updatedAt: true },
			});
		const { updatedAt } = await read();
		for (const envelopeId of ["one", "two"]) {
			const seen = { m: { projectId: "p", envelopeId } };
			await write({ seen });
			expect(await read()).toEqual({ leftProjects: { seen }, updatedAt });
		}
	});

	it("moves an account's version for an edit and not for its balance", async () => {
		const set = (data: object) =>
			client.assetAccount.update({ where: { id: "bank" }, data });
		expect((await set({ balance: "7" })).version).toBe(0);
		expect((await set({ isLiquid: true })).version).toBe(1);
	});

	it("marks the budget month a shared expense touches", async () => {
		await client.budgetBook.create({ data: book("b") });
		await client.sharedTransaction.create({
			data: {
				id: "s",
				description: "Dinner",
				amount: "8",
				currency: "USD",
				date: new Date("2026-04-20T00:00:00Z"),
				paidByType: "user",
				paidById: "me",
				createdByType: "user",
				createdById: "me",
				splitParticipants: {
					create: {
						id: "p",
						participantType: "user",
						participantId: "me",
						shareAmount: "8",
					},
				},
			},
		});
		const marks = await client.budgetDirty.findMany();
		expect(marks.map((m) => m.fromMonth)).toEqual([202604]);
	});
});

describe("queries", () => {
	beforeEach(async () => {
		for (const [id, categoryId] of [
			["a", null],
			["b", "c1"],
			["c", "c2"],
			["d", "c1"],
		] as const) {
			if (categoryId)
				await client.category.upsert({
					where: { id: categoryId },
					create: {
						id: categoryId,
						name: categoryId,
						color: "red",
						userId: "me",
					},
					update: {},
				});
			await client.expense.create({ data: { ...expense(id), categoryId } });
		}
	});
	const ids = (rows: { id: string }[]) => rows.map((r) => r.id).join("");

	it("reads NULL as unknown, as SQL does", async () => {
		const not = await client.expense.findMany({
			where: { categoryId: { not: "c1" } },
		});
		expect(ids(not)).toBe("c");
		const notEqual = await client.expense.findMany({
			where: { NOT: { categoryId: "c1" } },
		});
		expect(ids(notEqual)).toBe("c");
	});

	it("takes from the end with a negative take, from the cursor when there is one", async () => {
		const orderBy = { id: "asc" } as const;
		expect(ids(await client.expense.findMany({ orderBy, take: -2 }))).toBe(
			"cd",
		);
		expect(
			ids(
				await client.expense.findMany({
					orderBy,
					take: -2,
					skip: 1,
					cursor: { id: "d" },
				}),
			),
		).toBe("bc");
	});

	it("sorts nulls last going up and first going down", async () => {
		const by = async (sort: "asc" | "desc") =>
			ids(
				await client.expense.findMany({
					orderBy: [{ categoryId: sort }, { id: "asc" }],
				}),
			);
		expect(await by("asc")).toBe("bdca");
		expect(await by("desc")).toBe("acbd");
	});

	it("tells JSON null from an empty column", async () => {
		await client.budgetBook.create({
			data: { ...book("b"), styleUndo: Prisma.JsonNull },
		});
		const count = (styleUndo: object) =>
			client.budgetBook.count({ where: { styleUndo: { equals: styleUndo } } });
		expect(await count(Prisma.JsonNull)).toBe(1);
		expect(await count(Prisma.DbNull)).toBe(0);
		expect(await count(Prisma.AnyNull)).toBe(1);
	});

	it("throws on what it does not know instead of ignoring it", async () => {
		await expect(
			client.expense.findMany({ where: { nothing: 1 } as object }),
		).rejects.toThrow("Expense.nothing");
		await expect(
			client.expense.groupBy({
				by: ["currency"],
				having: { currency: "USD" },
			} as never),
		).rejects.toThrow("having");
	});
});
