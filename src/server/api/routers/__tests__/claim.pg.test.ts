/**
 * Taking over a person's place, on real Postgres through the real procedures.
 * A claim link and the join chooser never give more than Contributor, and a
 * place somebody took is not given twice. Both guards stand for older rows: a
 * person added today never holds a higher role, and a claim deletes them.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { claimRouter } from "~/server/api/routers/claim";
import { createCallerFactory } from "~/server/api/trpc";
import {
	addMember,
	contextOf,
	namedUser,
	seedExpense,
	seedGuest,
	seedTrip,
	type TestUser,
	type Trip,
} from "~/server/services/project/__tests__/trip-fixture";
import { adminDb } from "~/test/pg-harness";
import type { ProjectRole } from "~prisma";

vi.mock("~/server/mailer", () => ({ sendEmail: vi.fn(async () => {}) }));

const createClaim = createCallerFactory(claimRouter);
const as = (u: TestUser) => createClaim(contextOf(u.user));

describe("claiming a person", () => {
	let trip: Trip;
	let dana: TestUser;
	beforeEach(async () => {
		trip = await seedTrip();
		dana = await namedUser("Dana");
	});

	const samAs = (role: ProjectRole) =>
		adminDb.projectParticipant.updateMany({
			where: { projectId: trip.project.id, participantId: trip.sam.id },
			data: { role },
		});
	const linkForSam = async () => {
		const made = await as(trip.ana).generateLink({ shadowId: trip.sam.id });
		return made.token;
	};
	const roleOf = async (id: string) =>
		(
			await adminDb.projectParticipant.findFirst({
				where: { projectId: trip.project.id, participantId: id },
			})
		)?.role;
	const carShareOf = (id: string) =>
		adminDb.splitParticipant.count({
			where: { transactionId: trip.expenses.car.id, participantId: id },
		});
	/** Sam's row as claims left it before they absorbed the person. */
	const samTakenBy = (u: TestUser) =>
		adminDb.shadowProfile.update({
			where: { id: trip.sam.id },
			data: { claimedById: u.user.id, claimedAt: new Date() },
			select: { id: true },
		});

	it.each([
		["ORGANIZER", "CONTRIBUTOR"],
		["EDITOR", "CONTRIBUTOR"],
		["CONTRIBUTOR", "CONTRIBUTOR"],
		["VIEWER", "VIEWER"],
	] as const)("whose place is %s gives %s", async (had, gets) => {
		await samAs(had);
		await as(dana).claimByToken({ token: await linkForSam() });
		expect(await roleOf(dana.user.id)).toBe(gets);
		expect(await roleOf(trip.sam.id)).toBeUndefined();
		// Sam's BRL 30 of the car is Dana's now.
		expect(await carShareOf(dana.user.id)).toBe(1);
	});

	it("leaves the role of somebody who is in the project already", async () => {
		await samAs("ORGANIZER");
		await addMember(trip.project.id, "user", dana.user.id, "VIEWER");
		await as(dana).claimByToken({ token: await linkForSam() });
		expect(await roleOf(dana.user.id)).toBe("VIEWER");
	});

	it("is refused when somebody else took the place", async () => {
		const token = await linkForSam();
		await samTakenBy(trip.cam);
		await expect(as(dana).claimByToken({ token })).rejects.toMatchObject({
			code: "CONFLICT",
			message: "This person has already been linked to another account",
		});
		expect(await roleOf(dana.user.id)).toBeUndefined();
		expect(await carShareOf(dana.user.id)).toBe(0);
		expect(await carShareOf(trip.sam.id)).toBe(1);
	});

	describe("by a guest who joins", () => {
		const taxi = () =>
			seedExpense(trip.project.id, {
				description: "Taxi",
				amount: "60",
				currency: "BRL",
				date: "2026-10-11",
				paidBy: trip.refs.A,
				splits: [
					{ ...trip.refs.A, share: "30" },
					{ ...trip.refs.S, share: "30" },
				],
			});
		const join = async () => {
			const { guest, token } = await seedGuest(trip);
			const take = () =>
				createClaim({
					db: adminDb,
					session: null,
					headers: new Headers({ "x-guest-token": token }),
				}).linkGuestToGhost({
					linkId: guest.magicLinkId,
					guestSessionId: guest.id,
					shadowId: trip.sam.id,
				});
			return { guest, take };
		};

		it("keeps the role of the invite link", async () => {
			await samAs("ORGANIZER");
			const expense = await taxi();
			const { guest, take } = await join();
			await take();
			expect(await roleOf(guest.id)).toBe("CONTRIBUTOR");
			expect(
				await adminDb.splitParticipant.count({
					where: { transactionId: expense.id, participantId: guest.id },
				}),
			).toBe(1);
		});

		it("is refused when somebody else took the place", async () => {
			await samTakenBy(trip.cam);
			const { guest, take } = await join();
			await expect(take()).rejects.toMatchObject({
				code: "CONFLICT",
				message: "This person has already been linked to another account",
			});
			expect(await carShareOf(guest.id)).toBe(0);
			expect(await carShareOf(trip.sam.id)).toBe(1);
		});
	});
});
