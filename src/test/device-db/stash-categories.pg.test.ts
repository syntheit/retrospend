/**
 * The categories an undo puts back on shared rows: the server keeps them in
 * rows of their own, a phone in the stash itself, and both give back the same.
 */
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "~prisma";
import { createTestUser, fixtureDb } from "../pg-harness";
import { phones } from "./device-side";

type Stash = typeof import("~/server/services/entry/undo-stash");
type Side = { db: PrismaClient; stash: Stash };
const sides: Record<string, () => Side> = {
	"the server": () => server,
	"a phone": () => phone,
};
let server: Side;
let phone: Side;
let userId: string;

beforeAll(async () => {
	userId = (await createTestUser()).user.id;
	server = {
		db: fixtureDb,
		stash: await import("~/server/services/entry/undo-stash"),
	};
	const side = (await phones())();
	phone = {
		db: side.client as unknown as PrismaClient,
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
		const { db, stash } = side();
		const [kept, gone] = [randomUUID(), randomUUID()];
		await makeCategory(db, kept);
		const body = { transactionId: "a cost", shares: [] };
		const id = await db.$transaction((tx) =>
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
			db.$transaction((tx) => stash.takeStashWithCategories(tx, userId, id));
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
