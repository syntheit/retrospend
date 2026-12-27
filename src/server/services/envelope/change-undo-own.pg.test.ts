/**
 * The undo of an envelope edit reads ids out of stored JSON
 * (envelope_change.before, envelope.limitUndo). A row can come back from a
 * device (turning Advanced protection off), so whatever the JSON says, the undo
 * touches only the person's own memberships, categories, envelopes, recurring
 * expenses and accounts. Bob is in a project the person organizes: row-level
 * security lets an organizer write his membership and read his category, so
 * nothing but the undo itself stands between the JSON and his rows.
 */
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { userTransaction } from "~/server/db-tx";
import {
	sharedTx,
	shareOf,
} from "~/server/services/category/__tests__/merge-kit";
import { adminDb, fixtureDb } from "~/test/pg-harness";
import { augustBook, type seedUser } from "./__tests__/pg-fixture";
import { undoChange } from "./change-undo.service";
import { revertLimit } from "./limits.service";

type Ben = Awaited<ReturnType<typeof augustBook>>;

const TARGET = {
	kind: "MONTHLY",
	targetAmount: "10",
	targetCurrency: null,
	targetMode: "REFILL",
	targetCadence: "MONTH",
	targetMonthlyAmount: null,
	targetDueDate: null,
	targetRepeat: null,
	targetTemplateId: null,
	targetLiabilityId: null,
	targetStartMonth: null,
};

describe("the undo of an envelope edit, whatever its stored JSON names", () => {
	let me: Ben;
	let bob: Awaited<ReturnType<typeof seedUser>>;
	let mine: { id: string };
	let bobs: { id: string };
	let bobsEnvelope: string;
	let bobsGroup: string;
	let bobsTemplate: string;
	let bobsDebt: string;

	beforeAll(async () => {
		me = await augustBook();
		const other = await augustBook();
		bob = other;
		bobsEnvelope = other.diningEnv;
		bobsGroup = (
			await adminDb.envelopeGroup.findFirstOrThrow({
				where: { bookId: other.bookId },
				select: { id: true },
			})
		).id;
		bobsDebt = (
			await fixtureDb.assetAccount.create({
				data: {
					userId: other.user.id,
					name: "Card",
					type: "LIABILITY_CREDIT_CARD",
					currency: "USD",
					balance: 50,
				},
				select: { id: true },
			})
		).id;
		const split = await sharedTx(bob.user.id, bob.dining);
		await shareOf(split.id, bob.user.id, null);
		await shareOf(split.id, me.user.id, null);
		const project = await fixtureDb.project.create({
			data: {
				name: "Trip",
				createdById: me.user.id,
				participants: {
					create: [
						{
							participantType: "user",
							participantId: me.user.id,
							role: "ORGANIZER",
						},
						{
							participantType: "user",
							participantId: bob.user.id,
							role: "EDITOR",
						},
					],
				},
			},
			include: { participants: true },
		});
		const of = (id: string) =>
			project.participants.find((p) => p.participantId === id) as {
				id: string;
			};
		mine = of(me.user.id);
		bobs = of(bob.user.id);
		bobsTemplate = (
			await fixtureDb.recurringTemplate.create({
				data: {
					userId: bob.user.id,
					name: "Gym",
					amount: 5,
					currency: "USD",
					frequency: "MONTHLY",
					nextDueDate: new Date("2027-01-01"),
				},
				select: { id: true },
			})
		).id;
	});

	/** Plants an edit of the Dining envelope as a device could have sent it back. */
	async function plant(kind: string, before: object) {
		const id = randomUUID();
		await adminDb.envelopeChange.create({
			data: {
				id,
				bookId: me.bookId,
				kind: kind as "ARCHIVE",
				envelopeId: me.diningEnv,
				before,
				actorUserId: me.user.id,
				// Newer than every other, so the newest-first rule never hides the rest.
				createdAt: new Date(Date.now() + 60_000),
			},
		});
		return id;
	}
	const undo = (id: string) =>
		userTransaction(adminDb, me.user.id, (tx) =>
			undoChange(tx, me.user.id, { id } as never, new Date()),
		);
	const membership = (id: string) =>
		adminDb.projectParticipant.findUniqueOrThrow({
			where: { id },
			select: { budgetRouting: true, budgetEnvelopeId: true },
		});
	const UNTOUCHED = { budgetRouting: "CATEGORY", budgetEnvelopeId: null };
	const moved = { movementIds: [] };

	it("ARCHIVE routes only the person's own membership, and links only their own category", async () => {
		await undo(
			await plant("ARCHIVE", {
				...moved,
				links: [
					{ categoryId: bob.dining, from: me.diningEnv, to: null },
					{ categoryId: me.rent, from: me.diningEnv, to: null },
				],
				routes: [bobs.id, mine.id],
				groupMains: [],
			}),
		);
		expect(await membership(bobs.id)).toEqual(UNTOUCHED);
		expect(await membership(mine.id)).toEqual({
			budgetRouting: "ENVELOPE",
			budgetEnvelopeId: me.diningEnv,
		});
		expect(
			await adminDb.envelopeCategory.findMany({
				where: { bookId: me.bookId, envelopeId: me.diningEnv },
				select: { categoryId: true },
				orderBy: { categoryId: "asc" },
			}),
		).toEqual(
			[me.dining, me.rent].sort().map((categoryId) => ({ categoryId })),
		);
	});

	const merge = (more: object) => ({
		...moved,
		links: [],
		sources: [],
		target: TARGET,
		leftoverRule: "CARRY",
		leftoverSweepToId: null,
		rules: [],
		routes: [],
		sweeps: [],
		groupMains: [],
		payoffFrom: null,
		...more,
	});

	it("MERGE routes only the person's own membership", async () => {
		await adminDb.projectParticipant.updateMany({
			where: { id: { in: [bobs.id, mine.id] } },
			data: { budgetRouting: "CATEGORY", budgetEnvelopeId: null },
		});
		await adminDb.projectParticipant.update({
			where: { id: mine.id },
			data: { budgetRouting: "ENVELOPE", budgetEnvelopeId: me.diningEnv },
		});
		const another = await adminDb.envelope.findFirstOrThrow({
			where: { bookId: me.bookId, id: { not: me.diningEnv } },
			select: { id: true },
		});
		await adminDb.projectParticipant.update({
			where: { id: bobs.id },
			data: { budgetRouting: "ENVELOPE", budgetEnvelopeId: bobsEnvelope },
		});
		await undo(
			await plant(
				"MERGE",
				merge({
					routes: [
						{ id: bobs.id, from: another.id },
						{ id: mine.id, from: another.id },
					],
				}),
			),
		);
		expect((await membership(bobs.id)).budgetEnvelopeId).toBe(bobsEnvelope);
		expect((await membership(mine.id)).budgetEnvelopeId).toBe(another.id);
	});

	it("refuses another person's envelope, in everything that gets written, and changes nothing", async () => {
		const was = await membership(mine.id);
		const { id: myGroup } = await adminDb.envelopeGroup.findFirstOrThrow({
			where: { bookId: me.bookId },
			select: { id: true },
		});
		const cases = [
			merge({ routes: [{ id: mine.id, from: bobsEnvelope }] }),
			merge({
				links: [{ categoryId: me.rent, from: bobsEnvelope, to: null }],
			}),
			merge({ groupMains: [{ groupId: myGroup, from: bobsEnvelope }] }),
			merge({
				sweeps: [
					{ envelopeId: bobsEnvelope, from: me.diningEnv, rule: "SWEEP" },
				],
			}),
			merge({ groupMains: [{ groupId: bobsGroup, from: me.diningEnv }] }),
			merge({ leftoverRule: "SWEEP", leftoverSweepToId: bobsEnvelope }),
		];
		// A plan names the stayer, so the undo would write the old one into it.
		await adminDb.payoffPlan.create({
			data: {
				id: randomUUID(),
				bookId: me.bookId,
				strategy: "AVALANCHE",
				extraMonthly: 0,
				envelopeId: me.diningEnv,
			},
		});
		cases.push(merge({ payoffFrom: bobsEnvelope }));
		for (const before of cases)
			await expect(undo(await plant("MERGE", before))).rejects.toMatchObject({
				code: "INVALID",
			});
		expect(await membership(mine.id)).toEqual(was);
		await adminDb.envelopeChange.deleteMany({
			where: { bookId: me.bookId, undoneAt: null },
		});
	});

	it("looks up what it does not write in the person's own book only", async () => {
		// Row-level security lets a member of another budget write there; the undo
		// is of an edit of this one.
		const { bookId: bobsBook } = await adminDb.envelope.findUniqueOrThrow({
			where: { id: bobsEnvelope },
			select: { bookId: true },
		});
		const archivedAt = new Date("2026-09-01T00:00:00Z");
		await adminDb.budgetMember.create({
			data: { bookId: bobsBook, userId: me.user.id },
		});
		await adminDb.envelope.update({
			where: { id: bobsEnvelope },
			data: { archivedAt },
		});
		await undo(await plant("MERGE", merge({ sources: [bobsEnvelope] })));
		await undo(
			await plant("ARCHIVE", {
				...moved,
				links: [],
				routes: [],
				groupMains: [bobsGroup],
			}),
		);
		const envelope = await adminDb.envelope.findUniqueOrThrow({
			where: { id: bobsEnvelope },
		});
		expect(envelope.archivedAt).toEqual(archivedAt);
		const group = await adminDb.envelopeGroup.findUniqueOrThrow({
			where: { id: bobsGroup },
		});
		expect(group.mainEnvelopeId).toBeNull();
		await adminDb.budgetMember.deleteMany({
			where: { bookId: bobsBook, userId: me.user.id },
		});
	});

	it("refuses a target that follows another person's recurring expense or debt, in both undos that restore one", async () => {
		const target = {
			...TARGET,
			kind: "BILL",
			targetAmount: null,
			targetTemplateId: bobsTemplate,
		};
		await expect(
			undo(
				await plant("SET_TARGET", {
					target: {
						...target,
						targetTemplateId: null,
						targetLiabilityId: bobsDebt,
					},
					leftoverRule: "CARRY",
					leftoverSweepToId: null,
				}),
			),
		).rejects.toMatchObject({ code: "INVALID" });
		await adminDb.envelopeChange.deleteMany({
			where: { bookId: me.bookId, undoneAt: null },
		});
		await expect(
			undo(
				await plant("SET_TARGET", {
					target,
					leftoverRule: "CARRY",
					leftoverSweepToId: null,
				}),
			),
		).rejects.toMatchObject({ code: "INVALID" });
		await adminDb.budgetBook.update({
			where: { id: me.bookId },
			data: { fundingSource: "TARGETS" },
		});
		await adminDb.envelope.update({
			where: { id: me.diningEnv },
			data: {
				limitUndo: {
					previousTarget: target,
					leftover: null,
					month: 202001,
					scope: "FROM_NOW_ON",
					movementId: null,
				},
			},
		});
		await expect(
			userTransaction(adminDb, me.user.id, (tx) =>
				revertLimit(
					tx,
					me.user.id,
					{ id: randomUUID(), envelopeId: me.diningEnv } as never,
					new Date(),
				),
			),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(
			await adminDb.envelope.count({
				where: { targetTemplateId: bobsTemplate },
			}),
		).toBe(0);
	});
});
