/**
 * Reading one shared expense (getById) and asking what you may do with it
 * (canModify), through the web's own procedures on Postgres. Floripa (from the
 * trip fixture): Ana organizer, Ben editor, Cam contributor, Sam a shadow
 * contributor; here also Vic (viewer), Gus (guest contributor) and Olga, who
 * is not in the project. Both procedures share one rule for who may edit or
 * delete: organizers and editors always, a contributor their own, a viewer
 * never, a standalone expense its creator only, a locked one nobody.
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { sharedTransactionRouter } from "~/server/api/routers/shared-transaction";
import { createCallerFactory } from "~/server/api/trpc";
import { adminDb } from "~/test/pg-harness";
import type { ParticipantType } from "~prisma";
import {
	addMember,
	namedUser,
	seedExpense,
	seedGuest,
	seedTrip,
	type Trip,
} from "../project/__tests__/trip-fixture";

vi.mock("~/server/mailer", () => ({ sendEmail: vi.fn(async () => {}) }));

type User = Trip["ana"]["user"];

const asUser = (user: User) =>
	createCallerFactory(sharedTransactionRouter)({
		db: adminDb,
		session: {
			user: {
				id: user.id,
				role: user.role,
				email: user.email,
				name: user.name,
				isActive: true,
				protectionState: "OFF",
			},
		},
		headers: new Headers(),
	} as never);

const asGuest = (token: string) =>
	createCallerFactory(sharedTransactionRouter)({
		db: adminDb,
		session: null,
		headers: new Headers({ "x-guest-token": token }),
	} as never);

const asViewerLink = (linkId: string) =>
	createCallerFactory(sharedTransactionRouter)({
		db: adminDb,
		session: null,
		headers: new Headers({ "x-viewer-link-id": linkId }),
	} as never);

/** A guest of another project: a guest's client has no row-level security, so the procedure's own refusals show. */
async function foreignGuestToken() {
	return (await seedGuest(await seedTrip())).token;
}

async function world() {
	const trip = await seedTrip();
	const { A, B, C, S } = trip.refs;
	const vic = await namedUser("Vic");
	await addMember(trip.project.id, "user", vic.user.id, "VIEWER");
	const { guest, token } = await seedGuest(trip);
	const G = { type: "guest" as const, id: guest.id };
	await adminDb.user.update({
		where: { id: trip.ana.user.id },
		data: { avatarPath: "avatars/ana.png", image: "https://img.test/ana.png" },
	});
	await adminDb.user.update({
		where: { id: trip.ben.user.id },
		data: { image: "https://img.test/ben.png" },
	});
	// Only Ana's own share is accepted: nobody else has answered yet.
	const pending = await seedExpense(trip.project.id, {
		description: "Taxi",
		amount: "40",
		currency: "BRL",
		date: "2026-10-13",
		paidBy: A,
		splits: [
			{ ...A, share: "20" },
			{ ...B, share: "20", status: "PENDING" },
		],
	});
	// Cam created it and Gus is in the project but not on the split.
	const camsLunch = await seedExpense(trip.project.id, {
		description: "Lunch",
		amount: "30",
		currency: "BRL",
		date: "2026-10-14",
		paidBy: C,
		createdBy: C,
		splits: [
			{ ...C, share: "15" },
			{ ...A, share: "15" },
		],
	});
	const gusSnack = await seedExpense(trip.project.id, {
		description: "Snack",
		amount: "10",
		currency: "BRL",
		date: "2026-10-14",
		paidBy: G,
		createdBy: G,
		splits: [
			{ ...G, share: "10", status: "AUTO_ACCEPTED" },
			{ ...S, share: "0" },
		],
	});
	const standalone = await adminDb.sharedTransaction.create({
		data: {
			description: "Rent",
			amount: "100",
			currency: "BRL",
			date: new Date("2026-10-01T12:00:00Z"),
			splitMode: "PERCENTAGE",
			paidByType: "user",
			paidById: trip.ana.user.id,
			createdByType: "user",
			createdById: trip.ana.user.id,
			projectId: null,
			splitParticipants: {
				create: [
					{
						participantType: "user",
						participantId: trip.ana.user.id,
						shareAmount: "60",
						sharePercentage: "60",
						verificationStatus: "ACCEPTED",
					},
					{
						participantType: "user",
						participantId: trip.outsider.user.id,
						shareAmount: "40",
						sharePercentage: "40",
						verificationStatus: "PENDING",
					},
				],
			},
		},
	});
	return {
		trip,
		vic: vic.user,
		guest,
		token,
		pending,
		camsLunch,
		gusSnack,
		standalone,
	};
}

describe("getById", () => {
	it("gives the project's own expense with names, avatars, shares and flags", async () => {
		const { trip } = await world();
		const d = await asUser(trip.ana.user).getById({
			id: trip.expenses.hotel.id,
		});
		expect(d).toMatchObject({
			id: trip.expenses.hotel.id,
			description: "Hotel",
			amount: 300,
			currency: "BRL",
			splitMode: "EQUAL",
			projectId: trip.project.id,
			projectName: trip.project.name,
			isLocked: false,
			category: { id: trip.travel.id },
			paidBy: {
				participantType: "user",
				participantId: trip.ana.user.id,
				name: "Ana",
				avatarUrl: "/api/images/avatars/ana.png",
			},
			hasVerifiedParticipants: true,
			canEdit: true,
			canDelete: true,
		});
		expect(d.splitParticipants).toHaveLength(3);
		const by = (id: string) =>
			d.splitParticipants.find((s) => s.participantId === id);
		// An avatar file wins over the sign-in image; with neither there is none.
		expect(by(trip.ana.user.id)).toMatchObject({
			name: "Ana",
			avatarUrl: "/api/images/avatars/ana.png",
			shareAmount: 100,
			sharePercentage: null,
			verificationStatus: "ACCEPTED",
		});
		expect(by(trip.ben.user.id)).toMatchObject({
			name: "Ben",
			avatarUrl: "https://img.test/ben.png",
		});
		expect(by(trip.cam.user.id)).toMatchObject({
			name: "Cam",
			avatarUrl: null,
			verificationStatus: "PENDING",
		});
	});

	it("counts only the other people's accepted shares as verified", async () => {
		const { trip, pending } = await world();
		// Ana's own share is accepted, Ben's is not: none for Ana, Ana's for Ben.
		expect(
			(await asUser(trip.ana.user).getById({ id: pending.id }))
				.hasVerifiedParticipants,
		).toBe(false);
		expect(
			(await asUser(trip.ben.user).getById({ id: pending.id }))
				.hasVerifiedParticipants,
		).toBe(true);
	});

	it("reads percentages and a standalone expense for the creator and the other person only", async () => {
		const { trip, standalone } = await world();
		const d = await asUser(trip.outsider.user).getById({ id: standalone.id });
		expect(d).toMatchObject({
			projectId: null,
			projectName: null,
			category: null,
			splitMode: "PERCENTAGE",
			canEdit: false,
			canDelete: false,
		});
		// Row-level security shows a person only their own share of a standalone expense.
		expect(
			d.splitParticipants.map((s) => [
				s.name,
				s.shareAmount,
				s.sharePercentage,
			]),
		).toEqual([["Olga", 40, 40]]);
		const asAna = await asUser(trip.ana.user).getById({ id: standalone.id });
		expect(asAna).toMatchObject({ canEdit: true, canDelete: true });
		// The shares come back in no set order.
		expect(
			asAna.splitParticipants
				.map((s) => [s.name, s.shareAmount, s.sharePercentage])
				.sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
		).toEqual([
			["Ana", 60, 60],
			["Olga", 40, 40],
		]);
		// Ben has a project with Ana, but is not on this one: row-level security hides it.
		await expect(
			asUser(trip.ben.user).getById({ id: standalone.id }),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});

	it("lets a project member who is not on the split read it, by role", async () => {
		const { trip, vic, token, camsLunch } = await world();
		const cam = await asUser(trip.cam.user).getById({
			id: trip.expenses.car.id,
		});
		expect(cam).toMatchObject({ canEdit: false, canDelete: false });
		expect(await asUser(vic).getById({ id: camsLunch.id })).toMatchObject({
			canEdit: false,
			canDelete: false,
		});
		// The editor and the organizer may change one they are not on or did not create.
		expect(
			await asUser(trip.ben.user).getById({ id: camsLunch.id }),
		).toMatchObject({
			canEdit: true,
			canDelete: true,
		});
		expect(
			await asUser(trip.ana.user).getById({ id: trip.expenses.car.id }),
		).toMatchObject({
			canEdit: true,
			canDelete: true,
		});
		// A contributor changes their own.
		expect(
			await asUser(trip.cam.user).getById({ id: camsLunch.id }),
		).toMatchObject({
			canEdit: true,
			canDelete: true,
		});
		// A guest who is in the project reads but does not change another's.
		expect(await asGuest(token).getById({ id: camsLunch.id })).toMatchObject({
			canEdit: false,
			canDelete: false,
		});
	});

	it("names a guest and a shadow payer, with no avatar, and a guest may change their own", async () => {
		const { trip, token, gusSnack } = await world();
		const d = await asGuest(token).getById({ id: gusSnack.id });
		expect(d.paidBy).toEqual({
			participantType: "guest",
			participantId: d.paidBy.participantId,
			name: "Gus",
			avatarUrl: null,
		});
		expect(
			d.splitParticipants
				.map((s) => [s.participantType, s.name, s.avatarUrl])
				.sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
		).toEqual([
			["guest", "Gus", null],
			["shadow", "Sam", null],
		]);
		expect(d).toMatchObject({ canEdit: true, canDelete: true });
		expect(trip.sam.name).toBe("Sam");
	});

	it("says Deleted User for a removed account, Deleted Guest for a guest with no session, and Unknown for anyone else missing", async () => {
		const { trip } = await world();
		const seed = async (paidBy: { type: ParticipantType; id: string }) =>
			seedExpense(trip.project.id, {
				description: `Gone ${randomUUID().slice(0, 4)}`,
				amount: "10",
				currency: "BRL",
				date: "2026-10-15",
				paidBy,
				createdBy: trip.refs.A,
				splits: [{ ...trip.refs.A, share: "10" }],
			});
		const removed = await asUser(trip.ana.user).getById({
			id: (await seed({ type: "user", id: "DELETED_USER" })).id,
		});
		expect(removed.paidBy).toMatchObject({
			name: "Deleted User",
			avatarUrl: null,
		});
		const missing = async (type: ParticipantType) =>
			(
				await asUser(trip.ana.user).getById({
					id: (await seed({ type, id: randomUUID() })).id,
				})
			).paidBy.name;
		expect(await missing("user")).toBe("Unknown");
		expect(await missing("shadow")).toBe("Unknown");
		expect(await missing("guest")).toBe("Deleted Guest");
	});

	it("gives a settled expense to nobody to change", async () => {
		const { trip } = await world();
		expect(
			await asUser(trip.ana.user).getById({ id: trip.expenses.dinner.id }),
		).toMatchObject({
			isLocked: true,
			canEdit: false,
			canDelete: false,
		});
	});

	it("refuses an outsider, a viewer link and a missing expense", async () => {
		const { trip } = await world();
		// A person outside the project never sees the row; a guest of another project is told no.
		await expect(
			asUser(trip.outsider.user).getById({ id: trip.expenses.hotel.id }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			asGuest(await foreignGuestToken()).getById({
				id: trip.expenses.hotel.id,
			}),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: "Not a participant in this transaction",
		});
		const linkId = randomUUID();
		await adminDb.magicLink.create({
			data: {
				id: linkId,
				projectId: trip.project.id,
				roleGranted: "VIEWER",
				createdById: trip.ana.user.id,
			},
		});
		await expect(
			asViewerLink(linkId).getById({ id: trip.expenses.hotel.id }),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: "Viewers cannot access individual transaction details",
		});
		await expect(
			asUser(trip.ana.user).getById({ id: randomUUID() }),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
			message: "Transaction not found",
		});
	});
});

describe("canModify", () => {
	const can = (user: User, id: string) =>
		asUser(user).canModify({ transactionId: id });

	it("allows organizers and editors, and a contributor their own, with no reason", async () => {
		const { trip, camsLunch } = await world();
		const hotel = trip.expenses.hotel.id;
		// toStrictEqual: the reason key is absent, not undefined.
		expect(await can(trip.ana.user, hotel)).toStrictEqual({
			canEdit: true,
			canDelete: true,
		});
		expect(await can(trip.ben.user, hotel)).toStrictEqual({
			canEdit: true,
			canDelete: true,
		});
		expect(await can(trip.cam.user, camsLunch.id)).toStrictEqual({
			canEdit: true,
			canDelete: true,
		});
	});

	it("tells a contributor, a viewer and a non-member why not", async () => {
		const { trip, vic } = await world();
		const hotel = trip.expenses.hotel.id;
		expect(await can(trip.cam.user, hotel)).toStrictEqual({
			canEdit: false,
			canDelete: false,
			reason: "You can only modify expenses you created",
		});
		expect(await can(vic, hotel)).toStrictEqual({
			canEdit: false,
			canDelete: false,
			reason: "Viewers cannot edit or delete expenses",
		});
		expect(
			await asGuest(await foreignGuestToken()).canModify({
				transactionId: hotel,
			}),
		).toStrictEqual({
			canEdit: false,
			canDelete: false,
			reason: "Not a participant in this project",
		});
		// A person outside the project cannot see the row at all.
		expect(await can(trip.outsider.user, hotel)).toStrictEqual({
			canEdit: false,
			canDelete: false,
			reason: "Transaction not found",
		});
	});

	it("answers a standalone expense by its creator, and a settled one for everyone", async () => {
		const { trip, standalone } = await world();
		expect(await can(trip.ana.user, standalone.id)).toStrictEqual({
			canEdit: true,
			canDelete: true,
		});
		expect(await can(trip.outsider.user, standalone.id)).toStrictEqual({
			canEdit: false,
			canDelete: false,
			reason: "Only the creator can modify this expense",
		});
		// Locked wins over the organizer's role.
		expect(await can(trip.ana.user, trip.expenses.dinner.id)).toStrictEqual({
			canEdit: false,
			canDelete: false,
			reason: "Transaction is settled",
		});
	});

	it("answers a guest, a viewer link and a missing expense", async () => {
		const { trip, token, gusSnack, camsLunch } = await world();
		expect(
			await asGuest(token).canModify({ transactionId: gusSnack.id }),
		).toStrictEqual({
			canEdit: true,
			canDelete: true,
		});
		expect(
			await asGuest(token).canModify({ transactionId: camsLunch.id }),
		).toStrictEqual({
			canEdit: false,
			canDelete: false,
			reason: "You can only modify expenses you created",
		});
		const linkId = randomUUID();
		await adminDb.magicLink.create({
			data: {
				id: linkId,
				projectId: trip.project.id,
				roleGranted: "VIEWER",
				createdById: trip.ana.user.id,
			},
		});
		expect(
			await asViewerLink(linkId).canModify({ transactionId: camsLunch.id }),
		).toStrictEqual({
			canEdit: false,
			canDelete: false,
			reason: "Viewers cannot edit or delete expenses",
		});
		expect(await can(trip.ana.user, randomUUID())).toStrictEqual({
			canEdit: false,
			canDelete: false,
			reason: "Transaction not found",
		});
	});
});
