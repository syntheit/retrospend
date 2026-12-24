/**
 * What a write does past the columns it names: the stamp, the version and the
 * rows that pointed at a deleted one. The same calls run on Prisma over
 * Postgres and on the phone's client, and must leave the same rows.
 */
import { randomUUID } from "node:crypto";
import { createDeviceDb } from "@retrospend/device-db";
import { beforeAll, expect, it } from "vitest";
import type { PrismaClient } from "~prisma";
import { createTestUser, fixtureDb } from "../pg-harness";

const MADE = new Date("2026-01-01T00:00:00Z");
const ids = {
	user: "",
	book: randomUUID(),
	envelope: randomUUID(),
	category: randomUUID(),
	other: randomUUID(),
	template: randomUUID(),
	account: randomUUID(),
};
let phone: PrismaClient;

/** One envelope whose target is a template and whose money sits in an account. */
async function seed(db: PrismaClient): Promise<void> {
	const { user: userId, book: bookId } = ids;
	for (const id of [ids.category, ids.other])
		await db.category.create({
			data: { id, userId, name: id, color: "blue" },
		});
	await db.recurringTemplate.create({
		data: {
			id: ids.template,
			userId,
			name: "Rent",
			amount: "10",
			currency: "USD",
			frequency: "MONTHLY",
			nextDueDate: MADE,
		},
	});
	await db.assetAccount.create({
		data: {
			id: ids.account,
			userId,
			name: "Pot",
			type: "CASH",
			currency: "USD",
			balance: "1",
		},
	});
	await db.budgetBook.create({
		data: {
			id: bookId,
			currency: "USD",
			style: "FLEX",
			timeZone: "UTC",
			startDate: MADE,
			startMonth: 202601,
			createdById: userId,
		},
	});
	await db.envelope.create({
		data: {
			id: ids.envelope,
			bookId,
			name: "Rent",
			kind: "BILL",
			sortOrder: 0,
			targetTemplateId: ids.template,
			wealthAccountId: ids.account,
			updatedAt: MADE,
		},
	});
}

beforeAll(async () => {
	const { user } = await createTestUser();
	ids.user = user.id;
	phone = createDeviceDb().client as unknown as PrismaClient;
	await phone.user.create({
		data: {
			id: user.id,
			name: "Me",
			username: user.id,
			email: `${user.id}@example.invalid`,
		},
	});
	await seed(fixtureDb);
	await seed(phone);
});

const where = { id: ids.envelope };

/** Each write in the order it runs; what one leaves is there for the next. */
const WRITES: [string, (db: PrismaClient) => Promise<unknown>][] = [
	["an update of no column", (db) => db.envelope.update({ where, data: {} })],
	[
		"an update of an undefined column",
		(db) => db.envelope.update({ where, data: { name: undefined } }),
	],
	[
		"an update of many with no column",
		(db) => db.envelope.updateMany({ where, data: {} }),
	],
	[
		"an update that only adds a row under it",
		(db) =>
			db.envelope.update({
				where,
				data: {
					categories: {
						create: { categoryId: ids.category },
					},
				},
			}),
	],
	[
		"an upsert that finds the row and changes nothing",
		(db) =>
			db.envelope.upsert({
				where,
				update: {},
				create: {
					...where,
					bookId: ids.book,
					name: "x",
					kind: "NONE",
					sortOrder: 1,
				},
			}),
	],
	[
		"deleting the template it names",
		(db) => db.recurringTemplate.delete({ where: { id: ids.template } }),
	],
	[
		"deleting the account it names",
		(db) => db.assetAccount.delete({ where: { id: ids.account } }),
	],
	[
		"an update of a column to the value it has",
		(db) => db.envelope.update({ where, data: { name: "Rent" } }),
	],
];

it.each(WRITES)("%s leaves the row Postgres leaves", async (_name, write) => {
	const left = async (db: PrismaClient) => {
		const before = await db.envelope.findUniqueOrThrow({ where });
		const answer = (await write(db)) as { count?: number };
		const { updatedAt, version, ...row } = await db.envelope.findUniqueOrThrow({
			where,
			include: { categories: { select: { categoryId: true } } },
		});
		return {
			count: answer.count,
			stampMoved: updatedAt.getTime() !== before.updatedAt.getTime(),
			versions: version - before.version,
			links: row.categories,
			template: row.targetTemplateId,
			account: row.wealthAccountId,
		};
	};
	expect(await left(phone)).toEqual(await left(fixtureDb));
});
