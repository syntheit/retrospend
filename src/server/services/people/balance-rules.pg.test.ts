/**
 * What a balance between two people counts, on real Postgres through the
 * procedures that show it: the People list and the person page (which each
 * have a loader of their own), the project page and GET /figures.
 *
 * ARS is everybody's home currency; `minor` is centavos, so 1 is ARS 0.01.
 */
import { contract } from "@retrospend/api-contract";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { peopleRouter } from "~/server/api/routers/people";
import { settlementRouter } from "~/server/api/routers/settlement";
import { createCallerFactory } from "~/server/api/trpc";
import {
	ars,
	arsUser,
	ref,
	seedProject,
	seedRates,
	seedShare,
	type TestUser,
} from "~/server/api/v1/__tests__/g3-fixtures";
import {
	asMobile,
	call,
	expectBody,
} from "~/server/api/v1/core/__tests__/harness";
import {
	addMember,
	callerFor,
	contextOf,
} from "~/server/services/project/__tests__/trip-fixture";
import type { ParticipantRef } from "~/server/services/shared-expenses/types";
import { adminDb, fixtureDb } from "~/test/pg-harness";

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));
vi.mock("~/server/mailer", () => ({ sendEmail: vi.fn(async () => {}) }));

const people = (u: TestUser) =>
	createCallerFactory(peopleRouter)(contextOf(u.user));
const payments = (u: TestUser) =>
	createCallerFactory(settlementRouter)(contextOf(u.user));

/** What the People list says between `me` and `other`; undefined when not listed. */
const onList = async (me: TestUser, other: TestUser) => {
	const { people: listed } = await people(me).overview();
	return listed.find((p) => p.person.id === other.user.id)?.net;
};
/** What the person page of `other` says to `me`. */
const onPage = async (me: TestUser, other: TestUser) =>
	(await people(me).page(ref(other))).net;

let ana: TestUser;
let ben: TestUser;
beforeAll(seedRates);
beforeEach(async () => {
	ana = await arsUser();
	ben = await arsUser();
});

describe("a balance inside one project", () => {
	/** `from` paid `to`, and both agree. */
	const paid = (
		from: TestUser,
		to: TestUser,
		amount: string,
		projectId?: string,
	) =>
		adminDb.settlement.create({
			data: {
				fromParticipantType: "user",
				fromParticipantId: from.user.id,
				toParticipantType: "user",
				toParticipantId: to.user.id,
				amount,
				currency: "ARS",
				status: "FINALIZED",
				projectId: projectId ?? null,
			},
		});

	it("leaves out what the two share elsewhere: every kind of row, both ways", async () => {
		const projectId = await seedProject(ana, [{ user: ben, role: "EDITOR" }]);
		// Inside: 500 - 150 - 200 + 40 = Ben owes Ana 190.
		await seedShare(ref(ana), ref(ben), "500", "ARS", { projectId });
		await seedShare(ref(ben), ref(ana), "150", "ARS", { projectId });
		await paid(ben, ana, "200", projectId);
		await paid(ana, ben, "40", projectId);
		// Outside: 4,000 - 300 - 70 + 9 = 3,639.
		await seedShare(ref(ana), ref(ben), "4000", "ARS");
		await seedShare(ref(ben), ref(ana), "300", "ARS");
		await paid(ben, ana, "70");
		await paid(ana, ben, "9");

		const headers = await asMobile(ana.user.id);
		const figure = async (narrowing: string) => {
			const { figures } = await expectBody<{
				figures: { id: string; lines: { minor: number; currency: string }[] }[];
			}>(
				await call(
					`/figures?ids=balance.person&personId=user:${ben.user.id}${narrowing}`,
					{ headers },
				),
				contract.figures.read,
			);
			return figures.map((f) => f.lines);
		};
		expect(await figure(`&projectId=${projectId}`)).toEqual([[ars(19_000)]]);
		// 190 + 3,639.
		expect(await figure("")).toEqual([[ars(382_900)]]);

		const page = await callerFor(ana.user).pageView({ id: projectId });
		expect(page.members.find((m) => !m.isMe)?.withMe).toEqual([ars(19_000)]);
		expect(await onList(ana, ben)).toEqual(ars(382_900));
		expect(await onPage(ana, ben)).toEqual(ars(382_900));
	});
});

describe("a person an expense names twice", () => {
	/** A person `by` added, whose place `user` took before claims absorbed them. */
	const oldNameOf = async (
		user: TestUser,
		by: TestUser,
	): Promise<ParticipantRef> => {
		const ghost = await fixtureDb.shadowProfile.create({
			data: {
				createdById: by.user.id,
				name: "Old name",
				claimedById: user.user.id,
				claimedAt: new Date(),
			},
		});
		return { participantType: "shadow", participantId: ghost.id };
	};
	/** ARS 900 paid by `payer`, 300 each for the three names. */
	const lunch = (
		payer: TestUser,
		names: ParticipantRef[],
		projectId: string | null = null,
	) =>
		adminDb.sharedTransaction.create({
			data: {
				description: "Lunch",
				amount: "900",
				currency: "ARS",
				date: new Date("2026-10-08"),
				paidByType: "user",
				paidById: payer.user.id,
				createdByType: "user",
				createdById: payer.user.id,
				projectId,
				splitParticipants: {
					create: names.map((p) => ({
						...p,
						shareAmount: "300",
						verificationStatus: "ACCEPTED" as const,
					})),
				},
			},
		});

	it("owes one share, on the list and on their page", async () => {
		const benBefore = await oldNameOf(ben, ana);
		await lunch(ana, [ref(ana), ref(ben), benBefore]);
		expect(await onList(ana, ben)).toEqual(ars(30_000));
		expect(await onPage(ana, ben)).toEqual(ars(30_000));
	});

	it("owes one share seen from their own side too", async () => {
		const anaBefore = await oldNameOf(ana, ben);
		// Ana sees the name Ben keeps for her, and its share, in a project they share.
		const projectId = await seedProject(ben, [{ user: ana, role: "EDITOR" }]);
		await addMember(
			projectId,
			"shadow",
			anaBefore.participantId,
			"CONTRIBUTOR",
		);
		await lunch(ben, [ref(ben), ref(ana), anaBefore], projectId);
		expect(await onList(ana, ben)).toEqual(ars(-30_000));
		expect(await onPage(ana, ben)).toEqual(ars(-30_000));
	});
});

describe("Everything, paid and not confirmed yet", () => {
	it("is even for the payer at once, the debt cancelled against it included", async () => {
		const projectId = await seedProject(ana, [{ user: ben, role: "EDITOR" }]);
		// Ana owes 1,000 outside projects, Ben owes 300 in the project: she pays 700.
		await seedShare(ref(ben), ref(ana), "1000", "ARS");
		await seedShare(ref(ana), ref(ben), "300", "ARS", { projectId });
		expect(await onList(ana, ben)).toEqual(ars(-70_000));

		await payments(ana).paymentRecord({
			person: ref(ben),
			direction: "outgoing",
			currency: "ARS",
			amount: null,
		});
		const rows = await adminDb.settlement.findMany({
			where: { fromParticipantId: { in: [ana.user.id, ben.user.id] } },
			select: {
				fromParticipantId: true,
				amount: true,
				isOffset: true,
				status: true,
			},
		});
		expect(
			rows
				.map((r) => [
					r.fromParticipantId === ana.user.id ? "Ana" : "Ben",
					Number(r.amount),
					r.isOffset,
					r.status,
				])
				.sort(),
		).toEqual([
			["Ana", 300, true, "PROPOSED"],
			["Ana", 700, false, "PROPOSED"],
			["Ben", 300, true, "PROPOSED"],
		]);
		expect(await onList(ana, ben)).toEqual(ars(0));
		expect(await onPage(ana, ben)).toEqual(ars(0));
		// Ben has not said he got it.
		expect(await onList(ben, ana)).toEqual(ars(70_000));
	});
});
