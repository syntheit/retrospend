/**
 * Deleting your own shared expense with keepForUndo hands back a stash, and
 * sharedExpense.restore (the pane's Undo) puts the expense and its shares
 * back as they were. The stash works once.
 */
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { createUserScopedDb } from "~/server/db";
import {
	arsUser,
	seedArsRates,
	TODAY,
} from "~/server/services/accounts/test-fixtures";
import {
	createSharedExpense,
	deleteSharedExpense,
	restoreSharedExpense,
} from "~/server/services/entry/shared.mutation";
import {
	seedUser,
	setupInput,
} from "~/server/services/envelope/__tests__/pg-fixture";
import { getMonth } from "~/server/services/envelope/read.service";
import { setupEnvelopeBook } from "~/server/services/envelope/setup.mutation";
import { forUser } from "~/server/services/preview";
import { adminDb, createTestUser } from "~/test/pg-harness";

beforeAll(seedArsRates);

describe("Undo of a shared expense delete", () => {
	it("brings the expense and its shares back, once", async () => {
		const { user } = await arsUser();
		const { user: ben } = await createTestUser();
		const who = (id: string) => ({
			participantType: "user" as const,
			participantId: id,
		});
		const created = await forUser(user.id).apply(createSharedExpense, {
			amount: 9000,
			currency: "ARS",
			description: `Cena ${randomUUID()}`,
			date: TODAY,
			paidBy: who(user.id),
			splitWith: [who(user.id), who(ben.id)],
			splitMode: "EQUAL",
		});
		const id = created.value.id;
		const gone = await forUser(user.id).apply(deleteSharedExpense, {
			id,
			confirmUnsettled: true,
			keepForUndo: true,
		});
		expect(gone.value.stash).not.toBeNull();
		expect(
			await adminDb.sharedTransaction.findUnique({ where: { id } }),
		).toBeNull();

		const stash = gone.value.stash as string;
		await forUser(user.id).apply(restoreSharedExpense, { stash });
		const back = await adminDb.sharedTransaction.findUniqueOrThrow({
			where: { id },
			include: { splitParticipants: true },
		});
		expect(Number(back.amount)).toBe(9000);
		expect(back.splitParticipants.map((p) => p.participantId).sort()).toEqual(
			[user.id, ben.id].sort(),
		);

		await expect(
			forUser(user.id).apply(restoreSharedExpense, { stash }),
		).rejects.toThrow();
	});

	it("puts back a person's own share category that the creator cannot read, so no Needs you item appears", async () => {
		const { user } = await arsUser();
		const paz = await seedUser();
		await forUser(paz.user.id).apply(setupEnvelopeBook, {
			...setupInput(paz),
			timeZone: "UTC",
		});
		const who = (id: string) => ({
			participantType: "user" as const,
			participantId: id,
		});
		const created = await forUser(user.id).apply(createSharedExpense, {
			amount: 40,
			currency: "USD",
			description: `Dinner ${randomUUID()}`,
			date: TODAY,
			paidBy: who(user.id),
			splitWith: [who(user.id), who(paz.user.id)],
			splitMode: "EQUAL",
		});
		const id = created.value.id;
		// Paz filed her own share under her own Dining, which the creator never sees.
		await adminDb.splitParticipant.updateMany({
			where: { transactionId: id, participantId: paz.user.id },
			data: { categoryId: paz.dining, categorySource: "USER" },
		});
		expect((await getMonth(paz.user.id))?.shares.unresolved).toBe(0);

		const gone = await forUser(user.id).apply(deleteSharedExpense, {
			id,
			confirmUnsettled: true,
			keepForUndo: true,
		});
		await forUser(user.id).apply(restoreSharedExpense, {
			stash: gone.value.stash as string,
		});

		const share = await adminDb.splitParticipant.findFirstOrThrow({
			where: { transactionId: id, participantId: paz.user.id },
		});
		expect(share.categoryId).toBe(paz.dining);
		expect(share.categorySource).toBe("USER");
		expect((await getMonth(paz.user.id))?.shares.unresolved).toBe(0);
	});

	it("drops a share category deleted before the undo instead of failing on the foreign key", async () => {
		const { user } = await arsUser();
		const paz = await seedUser();
		const who = (id: string) => ({
			participantType: "user" as const,
			participantId: id,
		});
		const created = await forUser(user.id).apply(createSharedExpense, {
			amount: 40,
			currency: "USD",
			description: `Lunch ${randomUUID()}`,
			date: TODAY,
			paidBy: who(user.id),
			splitWith: [who(user.id), who(paz.user.id)],
			splitMode: "EQUAL",
		});
		const id = created.value.id;
		await adminDb.splitParticipant.updateMany({
			where: { transactionId: id, participantId: paz.user.id },
			data: { categoryId: paz.dining, categorySource: "USER" },
		});
		const gone = await forUser(user.id).apply(deleteSharedExpense, {
			id,
			confirmUnsettled: true,
			keepForUndo: true,
		});
		await adminDb.category.delete({ where: { id: paz.dining } });
		await forUser(user.id).apply(restoreSharedExpense, {
			stash: gone.value.stash as string,
		});
		const share = await adminDb.splitParticipant.findFirstOrThrow({
			where: { transactionId: id, participantId: paz.user.id },
		});
		expect(share.categoryId).toBeNull();
		expect(share.categorySource).toBeNull();
	});

	it("takes a copy an older version made, which names the categories itself", async () => {
		const { user } = await arsUser();
		const paz = await seedUser();
		const who = (id: string) => ({
			participantType: "user" as const,
			participantId: id,
		});
		const { value } = await forUser(user.id).apply(createSharedExpense, {
			amount: 40,
			currency: "USD",
			description: `Cab ${randomUUID()}`,
			date: TODAY,
			paidBy: who(user.id),
			splitWith: [who(user.id), who(paz.user.id)],
			splitMode: "EQUAL",
		});
		const gone = await forUser(user.id).apply(deleteSharedExpense, {
			id: value.id,
			confirmUnsettled: true,
			keepForUndo: true,
		});
		const stash = gone.value.stash as string;
		const db = createUserScopedDb(user.id);
		const row = await db.idempotencyKey.findFirstOrThrow({
			where: { key: `undo-stash:${stash}` },
		});
		const body = row.responseBody as {
			expense: object;
			shares: { participantId: string }[];
		};
		await db.idempotencyKey.update({
			where: { id: row.id },
			data: {
				responseBody: {
					...body,
					expense: { ...body.expense, categoryId: paz.dining },
					shares: body.shares.map((s) =>
						s.participantId === paz.user.id
							? { ...s, categoryId: paz.dining, categorySource: "TITLE" }
							: s,
					),
				},
			},
		});
		await forUser(user.id).apply(restoreSharedExpense, { stash });
		const back = await adminDb.sharedTransaction.findUniqueOrThrow({
			where: { id: value.id },
			include: { splitParticipants: true },
		});
		expect(back.categoryId).toBe(paz.dining);
		expect(
			back.splitParticipants.find((p) => p.participantId === paz.user.id),
		).toMatchObject({ categoryId: paz.dining, categorySource: "TITLE" });
	});

	it("gives no stash when Undo was not asked for", async () => {
		const { user } = await arsUser();
		const created = await forUser(user.id).apply(createSharedExpense, {
			amount: 1000,
			currency: "ARS",
			description: "Solo",
			date: TODAY,
			paidBy: { participantType: "user", participantId: user.id },
			splitWith: [{ participantType: "user", participantId: user.id }],
			splitMode: "EQUAL",
		});
		const gone = await forUser(user.id).apply(deleteSharedExpense, {
			id: created.value.id,
			confirmUnsettled: true,
		});
		expect(gone.value.stash).toBeNull();
	});

	it("does not let another user restore with the stash", async () => {
		const { user } = await arsUser();
		const { user: other } = await createTestUser();
		const created = await forUser(user.id).apply(createSharedExpense, {
			amount: 500,
			currency: "ARS",
			description: "Mine",
			date: TODAY,
			paidBy: { participantType: "user", participantId: user.id },
			splitWith: [{ participantType: "user", participantId: user.id }],
			splitMode: "EQUAL",
		});
		const gone = await forUser(user.id).apply(deleteSharedExpense, {
			id: created.value.id,
			confirmUnsettled: true,
			keepForUndo: true,
		});
		await expect(
			forUser(other.id).apply(restoreSharedExpense, {
				stash: gone.value.stash as string,
			}),
		).rejects.toThrow();
		// The owner can still use it: the failed try took nothing.
		await forUser(user.id).apply(restoreSharedExpense, {
			stash: gone.value.stash as string,
		});
	});

	it("takes only rows the stash module wrote, not a client key", async () => {
		const { user } = await arsUser();
		const stash = randomUUID();
		// The owner's own client: a body is sealed with their key.
		await createUserScopedDb(user.id).idempotencyKey.create({
			data: {
				userId: user.id,
				key: `undo-stash:${stash}`,
				requestHash: "client-request",
				completedAt: new Date(),
				status: 200,
				responseBody: { fake: true },
				expiresAt: new Date(Date.now() + 60_000),
			},
		});
		await expect(
			forUser(user.id).apply(restoreSharedExpense, { stash }),
		).rejects.toThrow();
	});
});
