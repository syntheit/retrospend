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
import { adminDb, sealedSuite } from "~/test/pg-harness";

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

/** API v1 answers these with ids and no names, so they never showed one. */
const RAW_RECORDS = ["project activity", "expense history"];

describe("a protected person's category names", () => {
	let readers: Record<string, () => Promise<string>>;
	let before: Record<string, string>;
	let after: Record<string, string>;
	let travelId: string;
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
					splitParticipants: [],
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
			"a guest reading the history": json(() =>
				createCallerFactory(auditLogRouter)(
					contextOf(guestHeaders),
				).transactionHistory({ transactionId: hotel }),
			),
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
	});

	it("are in every reader's answer before, so the check can fail", () => {
		const silent = Object.keys(before).filter(
			(name) => !before[name]?.includes("Travel"),
		);
		// A name sealed at rest opens for its owner only, so there nobody else
		// ever saw one, protection or not.
		expect(silent).toEqual(sealedSuite ? Object.keys(before) : RAW_RECORDS);
	});

	it("the raw change records name no category of another person, before either", () => {
		for (const name of RAW_RECORDS) {
			expect(before[name], name).toContain('"changes":{');
			expect(before[name], name).not.toContain(travelId);
		}
		expect(asOwner).toContain(travelId);
	});

	it("are in none of them after, and neither is the category's id", () => {
		for (const [name, text] of Object.entries(after)) {
			expect(text, name).toContain("Hotel");
			expect(text, name).not.toContain("Travel");
			expect(text, name).not.toContain(travelId);
		}
	});
});
