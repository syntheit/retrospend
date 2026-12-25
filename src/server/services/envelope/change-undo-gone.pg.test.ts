/**
 * An undo of an envelope edit after something the edit named is gone. The
 * stored edit keeps the ids of what it touched, and an envelope with no
 * history, a category or a membership can be deleted since. An id the undo only
 * looks up then finds nothing, which is no reason to refuse the rest.
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { forUser } from "~/server/services/preview";
import { adminDb, fixtureDb } from "~/test/pg-harness";
import { augustBook } from "./__tests__/pg-fixture";
import {
	archiveEnvelopeMutation,
	createEnvelopeMutation,
	mergeEnvelopesMutation,
	undoChangeMutation,
	updateEnvelopeMutation,
} from "./crud.mutation";

/** A budget, with its edits as the person makes them. Each returns the edit's id, for its undo. */
async function budget() {
	const b = await augustBook();
	const as = forUser(b.user.id);
	const edit = async (
		run: (id: string) => Promise<unknown>,
	): Promise<string> => {
		const id = randomUUID();
		await run(id);
		return id;
	};
	return {
		...b,
		create: (name: string, categoryIds: string[] = []) =>
			edit((id) =>
				as.apply(createEnvelopeMutation, {
					id,
					name,
					groupId: null,
					kind: "NONE",
					categoryIds,
				}),
			),
		update: (envelopeId: string, categoryIds: string[]) =>
			edit((id) =>
				as.apply(updateEnvelopeMutation, { id, envelopeId, categoryIds }),
			),
		archive: (envelopeId: string) =>
			edit((id) => as.apply(archiveEnvelopeMutation, { id, envelopeId })),
		merge: (fromIds: string[], intoId: string) =>
			edit((id) => as.apply(mergeEnvelopesMutation, { id, fromIds, intoId })),
		undo: (id: string) => as.apply(undoChangeMutation, { id }),
		category: async (name: string) =>
			(
				await fixtureDb.category.create({
					data: { name, color: "blue", userId: b.user.id },
				})
			).id,
	};
}

const archived = async (id: string) =>
	(await adminDb.envelope.findUniqueOrThrow({ where: { id } })).archivedAt !==
	null;

describe("undoing an edit after something it named is gone", () => {
	it("a combine: one of the empty envelopes was deleted by the undo of its creation", async () => {
		const b = await budget();
		const one = await b.create("One");
		const two = await b.create("Two");
		const merged = await b.merge([one, two], b.diningEnv);
		expect(await archived(two)).toBe(true);
		await b.undo(one);
		expect(await adminDb.envelope.count({ where: { id: one } })).toBe(0);
		await b.undo(merged);
		expect(await archived(two)).toBe(false);
	});

	it("a combine: the payoff plan's old envelope was deleted, and the plan has moved on", async () => {
		const b = await budget();
		const one = await b.create("One");
		const two = await b.create("Two");
		const plan = await adminDb.payoffPlan.create({
			data: {
				id: randomUUID(),
				bookId: b.bookId,
				strategy: "AVALANCHE",
				extraMonthly: 0,
				envelopeId: one,
			},
		});
		const merged = await b.merge([one, two], b.diningEnv);
		await adminDb.payoffPlan.update({
			where: { id: plan.id },
			data: { envelopeId: null },
		});
		await b.undo(one);
		await b.undo(merged);
		expect(await archived(two)).toBe(false);
		expect(
			(await adminDb.payoffPlan.findUniqueOrThrow({ where: { id: plan.id } }))
				.envelopeId,
		).toBeNull();
	});

	it("a combine: the plan that still names the stayer goes back to its old envelope", async () => {
		const b = await budget();
		const one = await b.create("One");
		const plan = await adminDb.payoffPlan.create({
			data: {
				id: randomUUID(),
				bookId: b.bookId,
				strategy: "AVALANCHE",
				extraMonthly: 0,
				envelopeId: one,
			},
		});
		await b.undo(await b.merge([one], b.diningEnv));
		expect(
			(await adminDb.payoffPlan.findUniqueOrThrow({ where: { id: plan.id } }))
				.envelopeId,
		).toBe(one);
	});

	it("an archive: the person left the project that was routed to the envelope", async () => {
		const b = await budget();
		const one = await b.create("One");
		const project = await fixtureDb.project.create({
			data: {
				name: "Trip",
				createdById: b.user.id,
				participants: {
					create: {
						participantType: "user",
						participantId: b.user.id,
						budgetRouting: "ENVELOPE",
						budgetEnvelopeId: one,
					},
				},
			},
		});
		const change = await b.archive(one);
		await adminDb.projectParticipant.deleteMany({
			where: { projectId: project.id },
		});
		await b.undo(change);
		expect(await archived(one)).toBe(false);
	});

	it("an update and a creation: the category they took in was deleted", async () => {
		const b = await budget();
		const pets = await b.category("Pets");
		const one = await b.create("One");
		const updated = await b.update(one, [pets]);
		await adminDb.category.delete({
			where: { id: pets },
			select: { id: true },
		});
		await b.undo(updated);
		const gifts = await b.category("Gifts");
		const two = await b.create("Two", [gifts]);
		await adminDb.category.delete({
			where: { id: gifts },
			select: { id: true },
		});
		await b.undo(two);
		expect(await adminDb.envelope.count({ where: { id: two } })).toBe(0);
	});
});
