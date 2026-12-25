/**
 * A guest whose session is gone reads "Deleted Guest" wherever a name is looked
 * up (guestNameOf, deleted-sentinels.ts): under the sentinel their live records
 * get, and under their old id, which the audit log's `changes` keep. Ana split a
 * dinner with a guest, who is a member of her project; there is no session for
 * either id. A lookup that fails must not call anybody deleted.
 */
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { auditLogRouter } from "~/server/api/routers/audit-log";
import { createCallerFactory } from "~/server/api/trpc";
import { DELETED_GUEST_SENTINEL } from "~/server/services/deleted-sentinels";
import { listActivity } from "~/server/services/expense-list";
import { resolvePeople } from "~/server/services/expense-list/people";
import { listV2Input } from "~/server/services/expense-list/types";
import {
	resolveParticipantNames as exportNames,
	nameOf,
} from "~/server/services/export/names";
import {
	participantLabel,
	resolveParticipantName,
} from "~/server/services/notifications";
import {
	batchResolveIdentities,
	resolveParticipantNames,
} from "~/server/services/project/identities";
import { listSharedParticipationsForUser } from "~/server/services/shared-expense-integration";
import {
	buildCreationSnapshot,
	formatFieldChanges,
	resolveActorName,
} from "~/server/services/shared-expenses/audit-log-formatter";
import { getBalancesFromPerspective } from "~/server/services/shared-expenses/balances-perspective.service";
import { PeopleService } from "~/server/services/shared-expenses/people.service";
import { getSharedTransactionDetail } from "~/server/services/shared-expenses/transaction-detail";
import { VerificationService } from "~/server/services/shared-expenses/verification.service";
import { adminDb, createTestUser, fixtureDb } from "~/test/pg-harness";
import { makeSession } from "~/test/trpc-test-utils";

const GONE = "Deleted Guest";

describe.each([
	["the old id", () => `gone-${randomUUID()}`],
	["the sentinel", () => DELETED_GUEST_SENTINEL],
])("a guest with no session, by %s", (_which, makeId) => {
	let ana: Awaited<ReturnType<typeof createTestUser>>;
	let guest: { participantType: "guest"; participantId: string };
	let me: { participantType: "user"; participantId: string };
	let projectId: string;
	let expenseId: string;

	beforeAll(async () => {
		ana = await createTestUser();
		guest = { participantType: "guest", participantId: makeId() };
		me = { participantType: "user", participantId: ana.user.id };
		projectId = (
			await fixtureDb.project.create({
				data: {
					name: "Trip",
					createdById: ana.user.id,
					participants: {
						create: [{ ...me, role: "ORGANIZER" }, { ...guest }],
					},
				},
			})
		).id;
		// The guest paid, Ana wrote it down, and the guest has not answered.
		expenseId = (
			await fixtureDb.sharedTransaction.create({
				data: {
					description: "Dinner",
					amount: 30,
					currency: "USD",
					date: new Date("2026-12-01T12:00:00Z"),
					paidByType: "guest",
					paidById: guest.participantId,
					createdByType: "user",
					createdById: ana.user.id,
					projectId,
					splitParticipants: {
						create: [
							{ ...me, shareAmount: 15, verificationStatus: "ACCEPTED" },
							{ ...guest, shareAmount: 15, verificationStatus: "PENDING" },
						],
					},
				},
			})
		).id;
	});

	it("the history's names: who did it, who was on it, who was taken off", async () => {
		const id = guest.participantId;
		expect(await resolveActorName(adminDb, "guest", id, new Map())).toBe(GONE);
		const snapshot = await buildCreationSnapshot(
			{
				amount: 30,
				currency: "USD",
				description: "Dinner",
				paidByType: "guest",
				paidById: id,
				splitParticipants: [{ ...guest, shareAmount: 15 }],
			},
			expenseId,
			adminDb,
			new Map(),
		);
		expect(snapshot?.paidBy).toBe(GONE);
		expect(snapshot?.participants.map((p) => p.name)).toEqual([GONE]);
		const share = { ...guest, shareAmount: 15 };
		for (const [before, after, label] of [
			[[], [share], `${GONE} added to split`],
			[[share], [], `${GONE} removed from split`],
		]) {
			const changes = await formatFieldChanges(
				{ splitParticipants: { old: before, new: after } },
				expenseId,
				"USD",
				adminDb,
				new Map(),
			);
			expect(changes?.map((c) => c.label)).toEqual([label]);
		}
	});

	it("the project's activity: somebody taken off the project", async () => {
		await adminDb.auditLogEntry.deleteMany({ where: { projectId } });
		await adminDb.auditLogEntry.create({
			data: {
				actorType: "user",
				actorId: ana.user.id,
				action: "PARTICIPANT_REMOVED",
				targetType: "PROJECT",
				targetId: projectId,
				projectId,
				changes: { ...guest },
			},
		});
		const { entries } = await createCallerFactory(auditLogRouter)({
			session: makeSession({ id: ana.user.id, name: ana.user.name }),
			db: ana.db,
			headers: new Headers(),
		}).projectActivityFeed({ projectId });
		expect(entries).toHaveLength(1);
		expect(entries[0]?.summary).toContain(GONE);
	});

	it("exports", async () => {
		expect(nameOf(await exportNames(ana.db, [guest]), guest)).toBe(GONE);
	});

	it("a project's members and payers", async () => {
		const [member] = await resolveParticipantNames(ana.db, [guest]);
		expect(member?.name).toBe(GONE);
		const byKey = await batchResolveIdentities(ana.db, [guest]);
		expect(byKey.get(`guest:${guest.participantId}`)?.name).toBe(GONE);
	});

	it("the people list", async () => {
		const people = await new PeopleService(ana.db, me).listPeople();
		expect(people.map((p) => p.identity.name)).toEqual([GONE]);
	});

	it("a project's balances", async () => {
		const { statements } = await getBalancesFromPerspective(
			ana.db,
			projectId,
			me,
		);
		expect(statements.map((s) => s.counterpart.name)).toEqual([GONE]);
	});

	it("one shared expense", async () => {
		const detail = await getSharedTransactionDetail(ana.db, me, expenseId);
		const names = detail.splitParticipants.map((p) => p.name);
		expect(names).toContain(GONE);
		expect(JSON.stringify(detail)).not.toContain("Unknown");
	});

	it("shares waiting for an answer", async () => {
		const pending = await new VerificationService(
			ana.db,
			me,
		).getOutgoingPending();
		expect(pending.map((p) => p.name)).toEqual([GONE]);
	});

	it("your shared expenses, and Activity's rows", async () => {
		const mine = await listSharedParticipationsForUser(ana.db, ana.user.id);
		expect(JSON.stringify(mine)).toContain(`"paidByName":"${GONE}"`);
		expect(JSON.stringify(mine)).not.toContain("Unknown");
		const key = `guest:${guest.participantId}`;
		expect((await resolvePeople(adminDb, [key])).get(key)?.name).toBe(GONE);
		const { items } = await listActivity(
			ana.db,
			ana.user.id,
			listV2Input.parse({}),
			"UTC",
			new Date("2026-12-10T12:00:00Z"),
		);
		expect(items.map((row) => row.payerName)).toEqual([GONE]);
	});

	it("a sentence says it; a notice leaves it to the reader's language", async () => {
		expect(await participantLabel("guest", guest.participantId)).toBe(GONE);
		expect(
			await resolveParticipantName("guest", guest.participantId),
		).toBeNull();
	});
});

describe("a deleted user and a deleted ghost on Activity's rows", () => {
	it("have their stand-in's name, not an empty one", async () => {
		const ghost = "shadow:DELETED_SHADOW_g1";
		const people = await resolvePeople(adminDb, ["user:DELETED_USER", ghost]);
		expect(people.get("user:DELETED_USER")?.name).toBe("Deleted User");
		expect(people.get(ghost)?.name).toBe("Deleted Participant");
	});
});

describe("a lookup that failed", () => {
	it("calls nobody deleted", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const broken = {
			guestSession: {
				findUnique: async () => {
					throw new Error("down");
				},
			},
		} as unknown as typeof adminDb;
		expect(await resolveActorName(broken, "guest", "g", new Map())).toBe(
			"Unknown user",
		);
		warn.mockRestore();
		const spy = vi
			.spyOn(adminDb.guestSession, "findUnique")
			.mockRejectedValue(new Error("down"));
		expect(await participantLabel("guest", "g")).toBe("Someone");
		spy.mockRestore();
	});
});
