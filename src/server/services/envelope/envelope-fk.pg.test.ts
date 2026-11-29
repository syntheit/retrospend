/**
 * The foreign keys that change an envelope row when another row goes (the
 * source scan in envelope-writers.test.ts lists the columns from the schema;
 * this holds the database to it): deleting a group, a followed recurring
 * expense, a followed debt or a Wealth account clears the column on the
 * envelope that pointed at it, and deleting the book removes its envelopes.
 * Nothing in the app's code writes those clears, so a version trigger on the
 * envelope table has to see them (slice-device-envelope-edits.md, item 6).
 */
import { describe, expect, it } from "vitest";
import { forUser } from "~/server/services/preview";
import { adminDb, fixtureDb } from "~/test/pg-harness";
import { Prisma } from "~prisma";
import { seedUser, setupInput } from "./__tests__/pg-fixture";
import { setupEnvelopeBook } from "./setup.mutation";

async function book() {
	const s = await seedUser();
	await forUser(s.user.id).apply(setupEnvelopeBook, {
		...setupInput(s),
		timeZone: "UTC",
	});
	const b = await adminDb.budgetBook.findFirstOrThrow({
		where: { createdById: s.user.id },
		include: { envelopes: true, groups: true },
	});
	const env = (name: string) =>
		b.envelopes.find((e) => e.name === name)?.id as string;
	return { s, b, env };
}

const account = (userId: string, type: "CASH" | "LIABILITY_LOAN") =>
	fixtureDb.assetAccount.create({
		data: {
			userId,
			name: type,
			type,
			currency: "USD",
			balance: new Prisma.Decimal("10"),
		},
	});

describe("the envelope table's foreign keys", () => {
	it("have the delete actions the schema names: set null for the four links, cascade for the book, no action for the sweep target", async () => {
		const rows = await adminDb.$queryRaw<{ col: string; action: string }[]>`
			SELECT a.attname AS col, c.confdeltype::text AS action
			FROM pg_constraint c
			JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
			WHERE c.conrelid = 'public.envelope'::regclass AND c.contype = 'f'
			ORDER BY 1`;
		// n set null, c cascade, a no action.
		expect(rows).toEqual([
			{ col: "bookId", action: "c" },
			{ col: "groupId", action: "n" },
			{ col: "leftoverSweepToId", action: "a" },
			{ col: "targetLiabilityId", action: "n" },
			{ col: "targetTemplateId", action: "n" },
			{ col: "wealthAccountId", action: "n" },
		]);
	});

	it("deleting a group, a template, a debt and a Wealth account clears the envelope's column", async () => {
		const { s, b, env } = await book();
		const template = await fixtureDb.recurringTemplate.create({
			data: {
				userId: s.user.id,
				name: "Rent",
				amount: "500",
				currency: "USD",
				frequency: "MONTHLY",
				nextDueDate: new Date("2026-12-20T15:00:00Z"),
				autoPay: false,
			},
		});
		const debt = await account(s.user.id, "LIABILITY_LOAN");
		const wealth = await account(s.user.id, "CASH");
		const group = b.groups.find((g) => g.name === "Spending")?.id as string;
		await adminDb.envelope.update({
			where: { id: env("Rent") },
			data: { targetTemplateId: template.id },
		});
		await adminDb.envelope.update({
			where: { id: env("Dining") },
			data: { targetLiabilityId: debt.id, wealthAccountId: wealth.id },
		});
		const read = (name: string) =>
			adminDb.envelope.findUniqueOrThrow({
				where: { id: env(name) },
				select: {
					groupId: true,
					targetTemplateId: true,
					targetLiabilityId: true,
					wealthAccountId: true,
				},
			});
		expect(await read("Dining")).toEqual({
			groupId: group,
			targetTemplateId: null,
			targetLiabilityId: debt.id,
			wealthAccountId: wealth.id,
		});
		await adminDb.recurringTemplate.delete({ where: { id: template.id } });
		await adminDb.assetAccount.delete({ where: { id: debt.id } });
		await adminDb.assetAccount.delete({ where: { id: wealth.id } });
		await adminDb.envelopeGroup.delete({ where: { id: group } });
		expect(await read("Rent")).toMatchObject({ targetTemplateId: null });
		expect(await read("Dining")).toEqual({
			groupId: null,
			targetTemplateId: null,
			targetLiabilityId: null,
			wealthAccountId: null,
		});
	});

	it("deleting the book removes its envelopes", async () => {
		const { b } = await book();
		expect(await adminDb.envelope.count({ where: { bookId: b.id } })).toBe(3);
		await adminDb.budgetBook.delete({ where: { id: b.id } });
		expect(await adminDb.envelope.count({ where: { bookId: b.id } })).toBe(0);
	});
});
