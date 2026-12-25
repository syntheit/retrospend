/**
 * Not yet P34: `protect` stands in for the real turn-on.
 *
 * Once a person turns protection on, nobody else sees the names of their
 * categories on shared costs. Every reader another person, a guest, a viewer
 * link or the public has is asked twice about the same trip: before (Ana's
 * Travel is on Hotel, and the readers show it) and after her category rows and
 * links are gone. The second answers are the ones a split with no category
 * always had, so nothing names what was there.
 */
import { randomUUID } from "node:crypto";
import { SEALED_COLUMNS } from "@retrospend/api-contract/protection-inventory";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { auditLogRouter } from "~/server/api/routers/audit-log";
import { exportRouter } from "~/server/api/routers/export";
import { sharedTransactionRouter } from "~/server/api/routers/shared-transaction";
import { createCallerFactory } from "~/server/api/trpc";
import { asMobile, call } from "~/server/api/v1/core/__tests__/harness";
import {
	anonymousCaller,
	seedGuest,
	seedTrip,
	type TestUser,
} from "~/server/services/project/__tests__/trip-fixture";
import { adminDb, fixtureDb, sealedSuite } from "~/test/pg-harness";
import { endsWithProtectionOff } from "~/test/protected-accounts";

endsWithProtectionOff();

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));
vi.mock("~/server/mailer", () => ({ sendEmail: vi.fn(async () => {}) }));

const contextOf = (headers: Record<string, string>, user?: TestUser["user"]) =>
	({
		db: adminDb,
		session: user && {
			user: {
				id: user.id,
				role: user.role,
				email: user.email,
				name: user.name,
				isActive: true,
				protectionState: "OFF",
			},
		},
		headers: new Headers(headers),
	}) as never;

/** What turning protection on leaves of a person's categories: no row, no link. */
async function protect(userId: string) {
	await adminDb.splitParticipant.updateMany({
		where: { participantType: "user", participantId: userId },
		data: SEALED_COLUMNS.SplitParticipant.cleared,
	});
	await adminDb.category.deleteMany({ where: { userId } });
	await adminDb.user.update({
		where: { id: userId },
		data: { protectionState: "ON" },
	});
}

/** API v1 answers these with the stored change records: ids, never names. */
const RAW_RECORDS = ["project activity", "expense history"];

describe("a protected person's category names", () => {
	let readers: Record<string, () => Promise<string>>;
	let before: Record<string, string>;
	let after: Record<string, string>;
	let travelId: string;
	let lodgingId: string;
	let asOwner: string;

	beforeAll(async () => {
		const trip = await seedTrip();
		const { guest, token } = await seedGuest(trip);
		const { ana, ben, project } = trip;
		const hotel = trip.expenses.hotel.id;
		travelId = trip.travel.id;
		await adminDb.splitParticipant.create({
			data: {
				transactionId: hotel,
				participantType: "guest",
				participantId: guest.id,
				shareAmount: "1",
			},
		});
		await adminDb.splitParticipant.updateMany({
			where: { transactionId: hotel, participantId: ana.user.id },
			data: { categoryId: travelId, categorySource: "USER" },
		});
		lodgingId = (
			await fixtureDb.category.create({
				data: { userId: ana.user.id, name: "Lodging", color: "sky" },
			})
		).id;
		// An edit that changed only the category, both Ana's own.
		await adminDb.auditLogEntry.create({
			data: {
				actorType: "user",
				actorId: ana.user.id,
				action: "EDITED",
				targetType: "SHARED_TRANSACTION",
				targetId: hotel,
				projectId: project.id,
				changes: { categoryId: { old: lodgingId, new: travelId } },
			},
		});
		await adminDb.auditLogEntry.create({
			data: {
				actorType: "user",
				actorId: ana.user.id,
				action: "CREATED",
				targetType: "SHARED_TRANSACTION",
				targetId: hotel,
				projectId: project.id,
				changes: {
					amount: 300,
					currency: "BRL",
					description: "Hotel",
					categoryId: travelId,
					paidByType: "user",
					paidById: ana.user.id,
					splitParticipants: [
						{
							participantType: "user",
							participantId: ana.user.id,
							shareAmount: 100,
							categoryId: travelId,
							categorySource: "USER",
						},
					],
				},
			},
		});
		const link = await adminDb.magicLink.create({
			data: {
				id: randomUUID(),
				projectId: project.id,
				roleGranted: "VIEWER",
				createdById: ana.user.id,
			},
		});
		const asBen = await asMobile(ben.user.id);
		const v1 = (path: string) => async () => {
			const res = await call(path, {
				headers: { ...asBen, "x-forwarded-for": "198.51.100.96" },
			});
			const text = await res.text();
			expect(res.status, `${path}: ${text}`).toBe(200);
			return text;
		};
		const json = (run: () => Promise<unknown>) => async () =>
			JSON.stringify(await run());
		const id = project.id;
		const guestHeaders = { "x-guest-token": token };
		const viewer = { "x-viewer-link-id": link.id };
		const history = (
			headers: Record<string, string>,
			user?: TestUser["user"],
		) =>
			json(() =>
				createCallerFactory(auditLogRouter)(
					contextOf(headers, user),
				).transactionHistory({ transactionId: hotel }),
			);
		const feed = (headers: Record<string, string>, user?: TestUser["user"]) =>
			json(() =>
				createCallerFactory(auditLogRouter)(
					contextOf(headers, user),
				).projectActivityFeed({ projectId: id }),
			);
		const files = createCallerFactory(exportRouter)(
			contextOf({}, ben.user),
		);
		readers = {
			"project page": v1(`/projects/${id}`),
			"project expenses": v1(`/projects/${id}/expenses`),
			"project activity": v1(`/projects/${id}/activity`),
			"one expense": v1(`/shared-expenses/${hotel}`),
			"expense history": v1(`/shared-expenses/${hotel}/history`),
			person: v1(`/people/user/${ana.user.id}`),
			"person ledger": v1(`/people/user/${ana.user.id}/ledger`),
			"the public page": json(() => anonymousCaller().publicPageView({ id })),
			"a guest's page": json(() =>
				anonymousCaller(guestHeaders).sharedPageView({ id }),
			),
			"a viewer link's page": json(() =>
				anonymousCaller({ "x-viewer-link-id": link.id }).sharedPageView({ id }),
			),
			"a guest reading one expense": json(() =>
				createCallerFactory(sharedTransactionRouter)(
					contextOf(guestHeaders),
				).getById({ id: hotel }),
			),
			"a member reading the history": history({}, ben.user),
			"a guest reading the history": history(guestHeaders),
			"a viewer link reading the history": history(viewer),
			"a member's activity": feed({}, ben.user),
			"a guest's activity": feed(guestHeaders),
			"a viewer link's activity": feed(viewer),
			"the project file": json(() =>
				files.exportProjectExpenses({ projectId: id, format: "csv" }),
			),
			"the person file": json(() =>
				files.exportPersonHistory({
					participantType: "user",
					participantId: ana.user.id,
					format: "csv",
				}),
			),
		};
		const readAll = async () => {
			const out: Record<string, string> = {};
			for (const [name, read] of Object.entries(readers))
				out[name] = await read();
			return out;
		};
		before = await readAll();
		asOwner = await (
			await call(`/shared-expenses/${hotel}/history`, {
				headers: {
					...(await asMobile(ana.user.id)),
					"x-forwarded-for": "198.51.100.96",
				},
			})
		).text();
		await protect(ana.user.id);
		after = await readAll();
		// Some twenty readers, each asked twice.
	}, 60_000);

	it("are in every reader's answer before, so the check can fail", () => {
		const silent = Object.keys(before).filter(
			(name) => !before[name]?.includes("Travel"),
		);
		// A name sealed at rest opens for its owner only, so there nobody else
		// ever saw one, protection or not. The history also words the edit.
		expect(silent).toEqual(
			sealedSuite ? Object.keys(before) : ["project activity"],
		);
	});

	it("the raw change records name no category of another person, before either", () => {
		for (const name of RAW_RECORDS) {
			expect(before[name], name).toContain('"changes":{');
			expect(before[name], name).not.toContain(travelId);
			expect(before[name], name).not.toContain(lodgingId);
			// Nor where the category came from, which only goes with the id.
			expect(before[name], name).not.toContain("categorySource");
		}
		expect(asOwner).toContain(travelId);
	});

	it("are in none of them after, and neither is a category's id", () => {
		for (const [name, text] of Object.entries(after)) {
			expect(text, name).toContain("Hotel");
			expect(text, name).not.toContain("Travel");
			expect(text, name).not.toContain(travelId);
			expect(text, name).not.toContain(lodgingId);
		}
	});
});
