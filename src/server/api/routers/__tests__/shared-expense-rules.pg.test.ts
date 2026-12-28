/**
 * Who and what a shared expense may name, on real Postgres through the web's
 * own procedures: only members of its project are charged, only people the
 * writer may bring in join it, moving one needs the role that adding one does,
 * and the amount is above zero. /api/v1 answers the same rules in
 * api/v1/shared-expenses/__tests__/shared-expenses.pg.test.ts.
 */
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { sharedTransactionRouter } from "~/server/api/routers/shared-transaction";
import { createCallerFactory } from "~/server/api/trpc";
import {
	addMember,
	contextOf,
	namedUser,
	seedGuest,
	seedTrip,
	type TestUser,
	type Trip,
} from "~/server/services/project/__tests__/trip-fixture";
import { adminDb, fixtureDb } from "~/test/pg-harness";
import type { ParticipantType } from "~prisma";

vi.mock("~/server/mailer", () => ({ sendEmail: vi.fn(async () => {}) }));

const createShared = createCallerFactory(sharedTransactionRouter);
const as = (u: TestUser) => createShared(contextOf(u.user));

const ref = (participantType: ParticipantType, participantId: string) => ({
	participantType,
	participantId,
});
const userRef = (u: TestUser) => ref("user", u.user.id);

const ghostOf = (u: TestUser, name: string) =>
	fixtureDb.shadowProfile.create({
		data: { createdById: u.user.id, name },
	});

const isMember = async (projectId: string, id: string) =>
	(await adminDb.projectParticipant.count({
		where: { projectId, participantId: id },
	})) === 1;

describe("a shared expense in a project", () => {
	let trip: Trip;
	beforeAll(async () => {
		trip = await seedTrip();
	});

	/** ARS 1,000 paid by Ana, split equally between her and `other`. */
	const dinner = (
		other: ReturnType<typeof ref>,
		projectId: string | undefined = trip.project.id,
	) => ({
		amount: 1000,
		currency: "ARS",
		description: "Dinner",
		date: new Date("2026-10-06T12:00:00Z"),
		paidBy: userRef(trip.ana),
		splitWith: [userRef(trip.ana), other],
		splitMode: "EQUAL" as const,
		projectId,
	});
	const written = () =>
		adminDb.sharedTransaction.count({
			where: { createdById: trip.ana.user.id },
		});
	const sharesOf = (id: string) =>
		adminDb.splitParticipant.count({ where: { participantId: id } });

	it("cannot charge somebody outside the project", async () => {
		const before = await written();
		await expect(
			as(trip.ana).create(dinner(userRef(trip.outsider))),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: expect.stringContaining("is not a member of this project"),
		});
		expect(await written()).toBe(before);
		expect(await sharesOf(trip.outsider.user.id)).toBe(0);
	});

	it("cannot be paid by somebody outside the project", async () => {
		await expect(
			as(trip.ana).create({
				...dinner(userRef(trip.ben)),
				paidBy: userRef(trip.outsider),
			}),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: expect.stringContaining("is not a member of this project"),
		});
	});

	it("cannot bring in a person that somebody else added", async () => {
		const ghost = await ghostOf(trip.outsider, "Paz");
		await expect(
			as(trip.ana).create(dinner(ref("shadow", ghost.id))),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: "You can only add people you know to this project",
		});
		expect(await sharesOf(ghost.id)).toBe(0);
		expect(await isMember(trip.project.id, ghost.id)).toBe(false);
	});

	it("brings in a person the writer added, and a member of the project with them", async () => {
		const ghost = await ghostOf(trip.ana, "Juan");
		await as(trip.ana).create(dinner(ref("shadow", ghost.id)));
		expect(await sharesOf(ghost.id)).toBe(1);
		expect(await isMember(trip.project.id, ghost.id)).toBe(true);
	});

	it("a guest cannot bring in anybody, not even a person of the project's owner", async () => {
		const { guest, token } = await seedGuest(trip);
		const ghost = await ghostOf(trip.ana, "Lucia");
		const asGuest = createShared({
			db: adminDb,
			session: null,
			headers: new Headers({ "x-guest-token": token }),
		});
		const me = ref("guest", guest.id);
		await expect(
			asGuest.create({
				...dinner(me),
				paidBy: me,
				splitWith: [me, ref("shadow", ghost.id)],
			}),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: "You can only add people you know to this project",
		});
		expect(await isMember(trip.project.id, ghost.id)).toBe(false);
	});

	it("does not move into a project the writer only views", async () => {
		const project = await adminDb.project.create({
			data: { name: "Bariloche", createdById: trip.outsider.user.id },
		});
		await addMember(project.id, "user", trip.outsider.user.id, "ORGANIZER");
		await addMember(project.id, "user", trip.ana.user.id, "VIEWER");
		await addMember(project.id, "user", trip.ben.user.id, "CONTRIBUTOR");
		const { transaction } = await as(trip.ana).create(
			dinner(userRef(trip.ben)),
		);
		const move = () =>
			as(trip.ana).update({ id: transaction.id, projectId: project.id });
		const projectNow = async () =>
			(
				await adminDb.sharedTransaction.findUniqueOrThrow({
					where: { id: transaction.id },
				})
			).projectId;

		await expect(move()).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(await projectNow()).toBe(trip.project.id);

		await adminDb.projectParticipant.updateMany({
			where: { projectId: project.id, participantId: trip.ana.user.id },
			data: { role: "CONTRIBUTOR" },
		});
		await move();
		expect(await projectNow()).toBe(project.id);
	});
});

describe("the amount of a shared expense", () => {
	let ana: TestUser;
	let ben: TestUser;
	beforeAll(async () => {
		ana = await namedUser("Ana");
		ben = await namedUser("Ben");
	});

	const cost = (amount: number) => ({
		id: randomUUID(),
		amount,
		currency: "ARS",
		description: "Coffee",
		date: new Date("2026-10-06T12:00:00Z"),
		paidBy: userRef(ana),
		splitWith: [userRef(ana), userRef(ben)],
		splitMode: "EQUAL" as const,
	});

	it.each([0, -100])("of %s is refused on create", async (amount) => {
		const input = cost(amount);
		await expect(as(ana).create(input)).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: expect.stringContaining("Amount must be positive"),
		});
		expect(
			await adminDb.sharedTransaction.count({ where: { id: input.id } }),
		).toBe(0);
	});

	it.each([0, -100])("of %s is refused on update", async (amount) => {
		const { transaction } = await as(ana).create(cost(1000));
		await expect(
			as(ana).update({ id: transaction.id, amount }),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: expect.stringContaining("Amount must be positive"),
		});
		const row = await adminDb.sharedTransaction.findUniqueOrThrow({
			where: { id: transaction.id },
			include: { splitParticipants: true },
		});
		expect(row.amount.toString()).toBe("1000");
		expect(row.splitParticipants.map((s) => s.shareAmount.toString())).toEqual([
			"500",
			"500",
		]);
	});

	it("of one cent is stored, all of it the payer's", async () => {
		const { transaction } = await as(ana).create(cost(0.01));
		const shares = await adminDb.splitParticipant.findMany({
			where: { transactionId: transaction.id },
		});
		expect(
			Object.fromEntries(
				shares.map((s) => [s.participantId, s.shareAmount.toString()]),
			),
		).toEqual({ [ana.user.id]: "0.01", [ben.user.id]: "0" });
	});
});
