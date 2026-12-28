/**
 * A payment that waits for the other side counts in a project's own figures at
 * once, on every read of the project: the list's settled mark, the summary and
 * the page's payments. Real Postgres, the web's own procedures.
 *
 * Ana paid ARS 1,000 for two, so Ben owes her ARS 500 and pays it.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { settlementRouter } from "~/server/api/routers/settlement";
import { createCallerFactory } from "~/server/api/trpc";
import { adminDb } from "~/test/pg-harness";
import {
	addMember,
	callerFor,
	contextOf,
	namedUser,
	seedExpense,
	type TestUser,
} from "./trip-fixture";

vi.mock("~/server/mailer", () => ({ sendEmail: vi.fn(async () => {}) }));

const ars = (minor: number) => ({ minor, currency: "ARS" });

describe("a payment that waits, in a project", () => {
	let ana: TestUser;
	let ben: TestUser;
	let projectId: string;

	beforeAll(async () => {
		ana = await namedUser("Ana");
		ben = await namedUser("Ben");
		projectId = (
			await adminDb.project.create({
				data: {
					name: "Depto",
					primaryCurrency: "ARS",
					createdById: ana.user.id,
				},
			})
		).id;
		await addMember(projectId, "user", ana.user.id, "ORGANIZER");
		await addMember(projectId, "user", ben.user.id, "EDITOR");
		const a = { type: "user" as const, id: ana.user.id };
		await seedExpense(projectId, {
			description: "Rent",
			amount: "1000",
			currency: "ARS",
			date: "2026-10-06",
			paidBy: a,
			splits: [
				{ ...a, share: "500" },
				{ type: "user", id: ben.user.id, share: "500" },
			],
		});
	});

	/** What Ana, who has not confirmed anything, reads in the three places. */
	const read = async () => {
		const caller = callerFor(ana.user);
		const [list, summary, page] = await Promise.all([
			caller.list({}),
			caller.summary({ projectId }),
			caller.pageView({ id: projectId }),
		]);
		return {
			settled: list.find((p) => p.id === projectId)?.isSettled,
			transfers: summary.transfers.length,
			balances: Object.fromEntries(
				summary.members.map((m) => [
					m.participantId === ana.user.id ? "Ana" : "Ben",
					m.lines[0]?.balance,
				]),
			),
			payments: page.payments.map((p) => ({
				from: p.from.name,
				to: p.to.name,
				amount: p.amount,
				pending: p.pending,
			})),
		};
	};

	it("settles the project and shows on its page before it is confirmed", async () => {
		expect(await read()).toEqual({
			settled: false,
			transfers: 1,
			balances: { Ana: ars(50_000), Ben: ars(-50_000) },
			payments: [],
		});

		await createCallerFactory(settlementRouter)(
			contextOf(ben.user),
		).paymentRecord({
			person: { participantType: "user", participantId: ana.user.id },
			direction: "outgoing",
			currency: "ARS",
			amount: "500",
		});

		expect(await read()).toEqual({
			settled: true,
			transfers: 0,
			balances: { Ana: ars(0), Ben: ars(0) },
			payments: [
				{ from: "Ben", to: "Ana", amount: ars(50_000), pending: true },
			],
		});
	});
});
