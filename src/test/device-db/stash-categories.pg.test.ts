/**
 * The categories an undo puts back on shared rows: the server keeps them in
 * rows of their own, a phone in the stash itself, and both give back the same.
 */
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { userTransaction } from "~/server/db-tx";
import type { Prisma, PrismaClient } from "~prisma";
import { createTestUser, fixtureDb } from "../pg-harness";
import { phones } from "./device-side";

type Stash = typeof import("~/server/services/entry/undo-stash");
type Work<T> = (tx: Prisma.TransactionClient) => Promise<T>;
interface Side {
	/** Every row, for what the test itself does. */
	db: PrismaClient;
	/** A transaction of the person's own. */
	run: <T>(work: Work<T>) => Promise<T>;
	stash: Stash;
}
const sides: Record<string, () => Side> = {
	"the server": () => server,
	"a phone": () => phone,
};
let server: Side;
let phone: Side;
let userId: string;

beforeAll(async () => {
	const { user, db: own } = await createTestUser();
	userId = user.id;
	server = {
		db: fixtureDb,
		run: (work) => userTransaction(own, userId, work),
		stash: await import("~/server/services/entry/undo-stash"),
	};
	const side = (await phones())();
	const held = side.client as unknown as PrismaClient;
	phone = {
		db: held,
		run: (work) => held.$transaction(work),
		stash: await import("~/server/services/entry/undo-stash"),
	};
	await phone.db.user.create({
		data: {
			id: userId,
			name: "Me",
			username: userId,
			email: `${userId}@example.invalid`,
		},
	});
});

const makeCategory = (db: PrismaClient, id: string) =>
	db.category.create({ data: { id, userId, name: id, color: "teal" } });

describe.each(Object.entries(sides))("a stash on %s", (_name, side) => {
	it("finds a category again that was gone meanwhile, and names none that was gone before", async () => {
		const { db, run, stash } = side();
		const [kept, gone] = [randomUUID(), randomUUID()];
		await makeCategory(db, kept);
		const body = { transactionId: "a cost", shares: [] };
		const id = await run((tx) =>
			stash.putUndoStash(tx, userId, body, {
				categories: [
					{ rowId: "a share", categoryId: kept, categorySource: "USER" },
					{ rowId: "a cost", categoryId: kept },
					{ rowId: "another", categoryId: gone, categorySource: "USER" },
					{ rowId: "unfiled", categoryId: null },
				],
			}),
		);
		// Merged into another, and brought back by the undo of that.
		await db.category.delete({ where: { id: kept } });
		await makeCategory(db, kept);

		const take = () =>
			run((tx) => stash.takeStashWithCategories(tx, userId, id));
		const taken = await take();
		expect(taken.body).toMatchObject(body);
		expect(taken.categories).toEqual(
			new Map([
				["a share", { categoryId: kept, categorySource: "USER" }],
				["a cost", { categoryId: kept, categorySource: null }],
			]),
		);
		await expect(take()).rejects.toThrow();
		expect(await db.idempotencyKey.count({ where: { userId } })).toBe(0);
	});
});
