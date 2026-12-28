/**
 * Deleting an expense with "Void the payment" on real Postgres, through the
 * web's own procedures: only payments in the expense's currency and project
 * go, however new the others are. Amounts of two currencies are never added up.
 *
 * Paz, a person Ana added, owes her ARS 500 and ARS 500 and USD 20 outside
 * projects, and ARS 90 in a project. Ana writes down four payments of hers:
 * ARS 700, then the three newer ones that must stay: USD 5, ARS 60 in the
 * project, and USD 1.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { settlementRouter } from "~/server/api/routers/settlement";
import { sharedTransactionRouter } from "~/server/api/routers/shared-transaction";
import { createCallerFactory } from "~/server/api/trpc";
import {
	arsUser,
	ref,
	seedProject,
	seedRates,
	seedShare,
	type TestUser,
} from "~/server/api/v1/__tests__/g3-fixtures";
import {
	addMember,
	contextOf,
} from "~/server/services/project/__tests__/trip-fixture";
import { adminDb, fixtureDb } from "~/test/pg-harness";
import { computeBalance } from "./balance";
import type { ParticipantRef } from "./types";

vi.mock("~/server/mailer", () => ({ sendEmail: vi.fn(async () => {}) }));

describe("deleting an expense and voiding the payment that covered it", () => {
	let ana: TestUser;
	let paz: ParticipantRef;
	let projectId: string;
	let second: string;

	beforeAll(async () => {
		await seedRates();
		ana = await arsUser();
		const ghost = await fixtureDb.shadowProfile.create({
			data: { createdById: ana.user.id, name: "Paz" },
		});
		paz = { participantType: "shadow", participantId: ghost.id };
		projectId = await seedProject(ana, []);
		await addMember(projectId, "shadow", ghost.id, "CONTRIBUTOR");

		await seedShare(ref(ana), paz, "500", "ARS", { date: "2026-10-08" });
		second = (
			await seedShare(ref(ana), paz, "500", "ARS", { date: "2026-10-09" })
		).id;
		await seedShare(ref(ana), paz, "20", "USD", { date: "2026-10-10" });
		await seedShare(ref(ana), paz, "90", "ARS", { projectId });

		const receive = (amount: string, currency: string, scope: string | null) =>
			createCallerFactory(settlementRouter)(contextOf(ana.user)).paymentRecord({
				person: paz,
				direction: "incoming",
				currency,
				amount,
				applyTo: [{ scope, currency }],
			});
		await receive("700", "ARS", null);
		await receive("5", "USD", null);
		await receive("60", "ARS", projectId);
		await receive("1", "USD", null);
	});

	const received = async () =>
		(
			await adminDb.settlement.findMany({
				where: { fromParticipantId: paz.participantId },
				orderBy: { initiatedAt: "asc" },
			})
		).map((s) => [Number(s.amount), s.currency, s.projectId]);
	const owes = async (projectScope: string | null) =>
		(await computeBalance(adminDb, ref(ana), paz, { projectScope }))
			.minorByCurrency;

	it("takes back the ARS payment and leaves the newer ones", async () => {
		expect(await received()).toEqual([
			[700, "ARS", null],
			[5, "USD", null],
			[60, "ARS", projectId],
			[1, "USD", null],
		]);
		// 1,000 - 700, and 20 - 5 - 1.
		expect(await owes(null)).toEqual({ ARS: 30_000, USD: 1_400 });

		// Without the second 500 Paz would be owed 200: the ARS 700 covered it.
		await createCallerFactory(sharedTransactionRouter)(
			contextOf(ana.user),
		).delete({ id: second, settled: "VOID_PAYMENT" });

		expect(await received()).toEqual([
			[5, "USD", null],
			[60, "ARS", projectId],
			[1, "USD", null],
		]);
		// The first 500 is owed again.
		expect(await owes(null)).toEqual({ ARS: 50_000, USD: 1_400 });
		expect(await owes(projectId)).toEqual({ ARS: 3_000 });
	});
});
