/**
 * An edit gives a split new shares while its people act on their own: whoever
 * stays keeps their row and what is theirs on it, and the shares always add up.
 */
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { TransactionTimeoutError, userTransaction } from "~/server/db-tx";
import { adminDb, createTestUser, fixtureDb } from "~/test/pg-harness";
import { markUnseen, replaceShares } from "./edit-shares";

/** USD 90 Beto paid and split with Ana, by percent; her share is filed and rejected. */
async function split() {
	const { user: ana } = await createTestUser();
	const { user: beto, db } = await createTestUser();
	const category = await fixtureDb.category.create({
		data: { userId: ana.id, name: "Food", color: "teal" },
	});
	const share = (participantId: string, more: object = {}) => ({
		id: randomUUID(),
		participantType: "user" as const,
		participantId,
		shareAmount: "45",
		sharePercentage: "50",
		verificationStatus: "ACCEPTED" as const,
		...more,
	});
	const { id, splitParticipants: before } =
		await fixtureDb.sharedTransaction.create({
			data: {
				description: "Dinner",
				amount: "90",
				currency: "USD",
				date: new Date("2026-12-01T12:00:00Z"),
				paidByType: "user",
				paidById: beto.id,
				createdByType: "user",
				createdById: beto.id,
				splitParticipants: {
					create: [
						share(beto.id),
						share(ana.id, {
							categoryId: category.id,
							categorySource: "USER",
							verificationStatus: "REJECTED",
							verifiedAt: new Date("2026-12-02T12:00:00Z"),
						}),
					],
				},
			},
			include: { splitParticipants: true },
		});
	const ref = (participantId: string) => ({
		participantType: "user" as const,
		participantId,
	});
	/** Beto's edit, with the shares as they were read above; the project asks people. */
	const rewrite = (next: Parameters<typeof replaceShares>[2]) =>
		userTransaction(db, beto.id, async (tx) => {
			const edit = {
				transactionId: id,
				actor: ref(beto.id),
				shares: before,
				autoAccept: false,
			};
			await replaceShares(tx, edit, next);
			await markUnseen(tx, edit, next);
		});
	const rowOf = (participantId: string) =>
		adminDb.splitParticipant.findFirst({
			where: { transactionId: id, participantId },
		});
	return {
		id,
		ana: ana.id,
		beto: beto.id,
		category,
		before,
		ref,
		rewrite,
		rowOf,
	};
}

describe("new shares for a split", () => {
	it("change every term of who stays, and leave the row and its category", async () => {
		const s = await split();
		const was = await s.rowOf(s.ana);
		// USD 90 by units, 1 to 2.
		await s.rewrite([
			{ ...s.ref(s.beto), shareAmount: 30, shareUnits: 1 },
			{ ...s.ref(s.ana), shareAmount: 60, shareUnits: 2 },
		]);
		const now = await s.rowOf(s.ana);
		expect({ ...now, shareAmount: now?.shareAmount.toString() }).toMatchObject({
			id: was?.id,
			createdAt: was?.createdAt,
			categoryId: s.category.id,
			categorySource: "USER",
			shareAmount: "60",
			sharePercentage: null,
			shareUnits: 2,
			verificationStatus: "PENDING",
			verifiedAt: null,
			rejectionReason: null,
			hasUnseenChanges: true,
		});
	});

	it("do not write a category as it was read: one chosen since stays", async () => {
		const s = await split();
		const other = await fixtureDb.category.create({
			data: { userId: s.ana, name: "Going out", color: "teal" },
		});
		// After the edit read the split.
		await adminDb.splitParticipant.updateMany({
			where: { transactionId: s.id, participantId: s.ana },
			data: { categoryId: other.id },
		});
		await s.rewrite([
			{ ...s.ref(s.beto), shareAmount: 45 },
			{ ...s.ref(s.ana), shareAmount: 45 },
		]);
		expect((await s.rowOf(s.ana))?.categoryId).toBe(other.id);
	});

	it("are written whole or not at all when somebody took themselves off since the split was read", async () => {
		const s = await split();
		const was = await s.rowOf(s.ana);
		await adminDb.splitParticipant.delete({ where: { id: was?.id } });
		await expect(
			s.rewrite([
				{ ...s.ref(s.beto), shareAmount: 30 },
				{ ...s.ref(s.ana), shareAmount: 60 },
			]),
		).rejects.toBeInstanceOf(TransactionTimeoutError);
		expect(await s.rowOf(s.ana)).toBeNull();
		expect(+((await s.rowOf(s.beto))?.shareAmount ?? 0)).toBe(45);
	});

	it("nor beside somebody who was put on it since", async () => {
		const s = await split();
		const { user: caro } = await createTestUser();
		await adminDb.splitParticipant.create({
			data: { transactionId: s.id, ...s.ref(caro.id), shareAmount: "0" },
		});
		await expect(
			s.rewrite([
				{ ...s.ref(s.beto), shareAmount: 30 },
				{ ...s.ref(s.ana), shareAmount: 60 },
			]),
		).rejects.toBeInstanceOf(TransactionTimeoutError);
		expect(+((await s.rowOf(s.ana))?.shareAmount ?? 0)).toBe(45);
	});

	it("take off who is not in them, and add who is new with nothing of anybody's", async () => {
		const s = await split();
		const { user: caro } = await createTestUser();
		await s.rewrite([
			{ ...s.ref(s.beto), shareAmount: 45 },
			{ ...s.ref(caro.id), shareAmount: 45 },
		]);
		expect(await s.rowOf(s.ana)).toBeNull();
		expect(await s.rowOf(caro.id)).toMatchObject({
			categoryId: null,
			categorySource: null,
			hasUnseenChanges: true,
		});
	});
});

/**
 * Code that makes or deletes shares by itself, and why that loses nobody's
 * category. Everything that changes a split's shares goes through edit-shares.ts.
 */
const BY_ITSELF: Readonly<Record<string, string>> = {
	"src/server/services/shared-expenses/edit-shares.ts": "the owner of the rule",
	"src/server/services/shared-expenses/snapshot.ts":
		"the undo of a delete: the expense and its shares are gone before it",
	"src/server/services/shared-expenses/remove-self.ts":
		"a person takes their own share off",
	"src/server/services/shared-expenses/remove-self.mutation.ts":
		"the undo of that, by the same person, refused when they are on it again",
	"src/server/services/shared-expenses/split-merge.ts":
		"two shares of one person become one: the row of who they are now stays",
};

describe("shares are made and deleted", () => {
	const ROOT = join(__dirname, "../../../..");
	const MAKES =
		/\.splitParticipant\s*\.\s*(create|createMany|createManyAndReturn|upsert|delete|deleteMany)\s*\(|(DELETE\s+FROM|INSERT\s+INTO)\s+"?split_participant"?\b/;
	const found = readdirSync(join(ROOT, "src"), {
		recursive: true,
		encoding: "utf8",
	})
		.map((f) => join(ROOT, "src", f))
		.filter((f) => /\.tsx?$/.test(f) && !/\.test\.|__tests__|\/test\//.test(f))
		.filter((f) => MAKES.test(readFileSync(f, "utf8")))
		.map((f) => relative(ROOT, f));

	it("only where a reason says it is safe", () => {
		expect(found.sort()).toEqual(Object.keys(BY_ITSELF).sort());
	});
});
