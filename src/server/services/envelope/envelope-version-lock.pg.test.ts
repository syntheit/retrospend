/**
 * The row lock of the version guard (assertEnvelopeVersion): an edit that
 * checked the version holds the envelope row until it ends, so a writer that
 * takes no book lock and changes the same row (deleting a recurring expense
 * clears targetTemplateId through the foreign key) waits for it, and the edit's
 * own write can never land on a version it did not check. Two connections:
 * `A` is an edit in its transaction, `B` is the delete on another.
 *
 * Hand-derived: the envelope follows a template (version 1 after setting it),
 * A reads version 1 and holds; B's delete must not finish while A is open;
 * once A commits B goes through and the version is 2.
 */
import { describe, expect, it } from "vitest";
import { userTransaction } from "~/server/db-tx";
import { forUser } from "~/server/services/preview";
import { adminDb, fixtureDb } from "~/test/pg-harness";
import { seedUser, setupInput } from "./__tests__/pg-fixture";
import { assertEnvelopeVersion } from "./envelope-version";
import { setupEnvelopeBook } from "./setup.mutation";

const PENDING = Symbol("pending");
const settled = <T>(p: Promise<T>, ms: number) =>
	Promise.race([
		p,
		new Promise<symbol>((r) => setTimeout(() => r(PENDING), ms)),
	]);

describe("the version guard's row lock", () => {
	it("a delete that clears the envelope's template waits for the edit that checked the version, and moves the version after it", async () => {
		const s = await seedUser();
		await forUser(s.user.id).apply(setupEnvelopeBook, {
			...setupInput(s),
			timeZone: "UTC",
		});
		// The name is sealed text and cannot be filtered on: read the book's envelopes and pick by name.
		const rent = (
			await adminDb.envelope.findMany({
				where: { book: { createdById: s.user.id } },
			})
		).find((e) => e.name === "Rent") as { id: string };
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
		await adminDb.envelope.update({
			where: { id: rent.id },
			data: { targetTemplateId: template.id },
		});
		const version = (
			await adminDb.envelope.findUniqueOrThrow({
				where: { id: rent.id },
			})
		).version;
		expect(version).toBe(1);

		let release: () => void = () => {};
		const hold = new Promise<void>((r) => {
			release = r;
		});
		let checked: () => void = () => {};
		const checkedA = new Promise<void>((r) => {
			checked = r;
		});
		const a = userTransaction(adminDb, s.user.id, async (tx) => {
			await assertEnvelopeVersion(tx, rent.id, version);
			checked();
			await hold;
			// A's own write, on the version it checked: nothing moved it in between.
			await tx.envelope.update({
				where: { id: rent.id },
				data: { icon: "house" },
			});
		});
		await checkedA;
		const b = adminDb.recurringTemplate.delete({ where: { id: template.id } });
		// B needs the row A holds, so it is still waiting well after it would have finished.
		expect(await settled(b, 1_000)).toBe(PENDING);
		expect(
			(await adminDb.envelope.findUniqueOrThrow({ where: { id: rent.id } }))
				.targetTemplateId,
		).toBe(template.id);
		release();
		await a;
		await b;
		const after = await adminDb.envelope.findUniqueOrThrow({
			where: { id: rent.id },
		});
		// A's icon change is one step (2), then the delete's clear is another (3): in that order, neither lost.
		expect({
			icon: after.icon,
			template: after.targetTemplateId,
			v: after.version,
		}).toEqual({
			icon: "house",
			template: null,
			v: 3,
		});
	}, 60_000);
});
