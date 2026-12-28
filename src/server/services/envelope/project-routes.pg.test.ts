/**
 * Changing where a project counts moves open months only, and its undo puts
 * everything back. The book and its figures: __tests__/bariloche.ts. It is
 * December, and September to November are closed.
 */
import { randomUUID } from "node:crypto";
import { monthViewFrom } from "@retrospend/domain/envelope/month-read";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createUserScopedDb } from "~/server/db";
import { holdAccount } from "~/server/db.sql";
import { userTransaction } from "~/server/db-tx";
import { forUser } from "~/server/services/preview";
import { removeParticipant } from "~/server/services/project/members.service";
import { engineStoreOf } from "~/test/engine-store";
import { holdLock } from "~/test/locks";
import { adminDb } from "~/test/pg-harness";
import { monthSourceOf } from "../../../../packages/engine/src/budget-figures";
import { storeBookSource } from "../../../../packages/engine/src/budget-source";
import {
	bariloche,
	book,
	CLOSED,
	closes,
	cost,
	KEPT,
	months,
	NOW,
	project,
	type Row,
	type World,
} from "./__tests__/bariloche";
import { hasBareClose } from "./bare-close.sql";
import { storeLeft } from "./close-rows";
import {
	fillClosedProjects,
	keepInFinishedMonths,
} from "./closed-projects.service";
import {
	archiveEnvelopeMutation,
	mergeEnvelopesMutation,
	undoChangeMutation,
} from "./crud.mutation";
import { lockBook } from "./movement-state";
import { changeRoutes } from "./project-routes";
import { getMonth } from "./read.service";
import {
	setProjectRoutingMutation,
	undoProjectRoutingMutation,
} from "./splits.mutation";

afterEach(() => vi.useRealTimers());

const BEFORE = book(KEPT, [130_000, 100_000, 0, 600_000]);
const BY_CATEGORY = {
	routing: "CATEGORY" as const,
	envelopeId: null,
};

const archive = (w: World) =>
	forUser(w.userId).apply(archiveEnvelopeMutation, {
		id: randomUUID(),
		envelopeId: w.viaje,
	});
const combine = (w: World) =>
	forUser(w.userId).apply(mergeEnvelopesMutation, {
		id: randomUUID(),
		intoId: w.comida,
		fromIds: [w.viaje],
	});
const undo = (w: World, id: string) =>
	forUser(w.userId).apply(undoChangeMutation, { id } as never);
const route = (
	w: World,
	to: {
		routing: "CATEGORY" | "ENVELOPE" | "NOT_IN_BUDGET";
		envelopeId: string | null;
	},
) =>
	forUser(w.userId).apply(setProjectRoutingMutation, {
		projectId: w.project,
		...to,
	});
/** Sam takes you off a project. */
const takeOff = (w: World, projectId = w.project) =>
	removeParticipant(createUserScopedDb(w.sam), { userId: w.sam }, "ORGANIZER", {
		projectId,
		participantType: "user",
		participantId: w.userId,
	});
const routeOf = (w: World) =>
	adminDb.projectParticipant.findFirst({
		where: { projectId: w.project, participantId: w.userId },
		select: { budgetRouting: true, budgetEnvelopeId: true },
	});
const inViaje = (w: World) => ({
	budgetRouting: "ENVELOPE",
	budgetEnvelopeId: w.viaje,
});

/** The figures after the next read, and that no close was made again. */
async function untouched(w: World, december: Row) {
	await getMonth(w.userId);
	expect(await months(w)).toEqual(book(KEPT, december));
	const rows = await closes(w);
	expect(rows.map((c) => [c.month, c.revision, c.recalc])).toEqual([
		[202609, 1, null],
		[202610, 1, null],
		[202611, 1, null],
	]);
	expect(rows[0]?.projects).toEqual({ [w.project]: w.viaje });
}

/** Closes as they were before they kept where projects counted. */
const strip = (w: World) =>
	adminDb.$executeRaw`UPDATE month_close SET summary = summary - 'projects' WHERE "bookId" = ${w.bookId}`;

describe("closed months stay as they are", () => {
	it("when the envelope is archived, and its undo puts December back", async () => {
		const w = await bariloche();
		const { value } = await archive(w);
		expect(value.closedMonths).toBe("kept");
		// Viaje's 130,000 goes to To assign; the 50,000 moves to Comida with its money.
		await untouched(w, [0, 100_000, 0, 730_000]);
		await undo(w, value.changeId);
		await untouched(w, [130_000, 100_000, 0, 600_000]);
		expect(await routeOf(w)).toEqual(inViaje(w));
	});

	it("when it is combined into another, and its undo puts December back", async () => {
		const w = await bariloche();
		const { value } = await combine(w);
		expect(value.closedMonths).toBe("kept");
		// Comida holds 100,000 + 130,000.
		await untouched(w, [0, 230_000, 0, 600_000]);
		await undo(w, value.changeId);
		await untouched(w, [130_000, 100_000, 0, 600_000]);
		expect(await routeOf(w)).toEqual(inViaje(w));
	});

	it("when the project counts by category instead, and its undo puts December back", async () => {
		const w = await bariloche();
		const { value } = await route(w, BY_CATEGORY);
		expect(value.closedMonths).toBe("kept");
		// December's 50,000 is Comida's: Viaje 180,000, Comida 100,000 - 50,000.
		await untouched(w, [180_000, 50_000, 0, 600_000]);
		await forUser(w.userId).apply(undoProjectRoutingMutation, {
			projectId: w.project,
			...value.previous,
			routesKept: true,
		});
		await untouched(w, [130_000, 100_000, 0, 600_000]);
	});

	it("when a project by category counts in an envelope from now on", async () => {
		const w = await bariloche("category");
		// September: Viaje 300,000, Comida 100,000 - 120,000. October's To assign pays the 20,000.
		const closed = {
			202609: [300_000, -20_000, 0, 600_000],
			202610: [300_000, 0, 0, 580_000],
			202611: [300_000, 0, 0, 580_000],
		};
		expect(await months(w)).toEqual({
			...closed,
			202612: [300_000, -50_000, 0, 580_000],
		});
		await route(w, { routing: "ENVELOPE", envelopeId: w.viaje });
		await getMonth(w.userId);
		expect(await months(w)).toEqual({
			...closed,
			202612: [250_000, 0, 0, 580_000],
		});
		const [september] = await closes(w);
		expect(september).toMatchObject({
			revision: 1,
			projects: { [w.project]: null },
		});
	});

	it("when an archive or a combine is undone after December closed", async () => {
		const JANUARY = new Date("2027-01-10T15:00:00Z");
		for (const [change, december, january] of [
			// The 50,000 stays in December's Comida; its money goes back to Viaje.
			[archive, [0, 100_000, 0, 730_000], [180_000, 50_000, 0, 600_000]],
			[combine, [0, 230_000, 0, 600_000], [180_000, 50_000, 0, 600_000]],
		] as const) {
			const w = await bariloche();
			const { value } = await change(w);
			vi.setSystemTime(JANUARY);
			await getMonth(w.userId);
			const closed = { ...book(KEPT, december) };
			expect(await months(w, JANUARY)).toEqual({ ...closed, 202701: december });
			await undo(w, value.changeId);
			await getMonth(w.userId);
			expect(await months(w, JANUARY)).toEqual({ ...closed, 202701: january });
			expect((await closes(w)).map((c) => c.revision)).toEqual([1, 1, 1, 1]);
		}
	});

	it("when you leave the project", async () => {
		const w = await bariloche();
		await strip(w);
		await adminDb.projectParticipant.updateMany({
			where: { projectId: w.project, participantId: w.userId },
			data: { role: "EDITOR" },
		});
		await removeParticipant(
			createUserScopedDb(w.userId),
			{ userId: w.userId },
			"CONTRIBUTOR",
			{
				projectId: w.project,
				participantType: "user",
				participantId: w.userId,
			},
		);
		expect(await routeOf(w)).toBeNull();
		await untouched(w, [180_000, 50_000, 0, 600_000]);
	});

	it("when somebody takes you off it, also when the closes did not say yet where it counted", async () => {
		const w = await bariloche();
		await strip(w);
		await takeOff(w);
		expect(await routeOf(w)).toBeNull();
		// The audit line is Sam's: the transaction is theirs again after the closes.
		expect(
			await adminDb.auditLogEntry.count({
				where: { action: "PARTICIPANT_REMOVED", actorId: w.sam },
			}),
		).toBe(1);
		await untouched(w, [180_000, 50_000, 0, 600_000]);
	});
});

describe("a finished month nobody has opened, when somebody takes you off a project", () => {
	const JANUARY = new Date("2027-01-02T15:00:00Z");
	const FEBRUARY = new Date("2027-02-03T15:00:00Z");
	const DECEMBER: Row = [130_000, 100_000, 0, 600_000];
	const leftOf = async (w: World) =>
		(
			await adminDb.budgetBook.findUniqueOrThrow({
				where: { id: w.bookId },
				select: { leftProjects: true },
			})
		).leftProjects;

	it("closes as if you were still on it, and the month it happened in counts by category", async () => {
		const w = await bariloche();
		vi.setSystemTime(JANUARY);
		await cost(w, w.project, 20_000, "2027-01-01");
		await takeOff(w);
		expect(await leftOf(w)).toEqual({
			months: { 202612: { [w.project]: w.viaje } },
		});
		// A look before anything closed December already has it right.
		const after = {
			...book(KEPT, DECEMBER),
			202701: [130_000, 80_000, 0, 600_000],
		};
		expect(await months(w, JANUARY)).toEqual(after);
		await getMonth(w.userId);
		expect(await months(w, JANUARY)).toEqual(after);
		expect((await closes(w)).at(-1)).toEqual({
			month: 202612,
			revision: 1,
			recalc: null,
			projects: { [w.project]: w.viaje },
			left: { [w.viaje]: 130_000, [w.comida]: 100_000, [w.otros]: 0 },
		});
		// The close says it from here on.
		expect(await leftOf(w)).toBeNull();
	});

	it("does so whenever you come back, with the month of the removal by category", async () => {
		const w = await bariloche();
		vi.setSystemTime(JANUARY);
		await cost(w, w.project, 20_000, "2027-01-01");
		await takeOff(w);
		vi.setSystemTime(FEBRUARY);
		await getMonth(w.userId);
		const january: Row = [130_000, 80_000, 0, 600_000];
		expect(await months(w, FEBRUARY)).toEqual({
			...book(KEPT, DECEMBER),
			202701: january,
			202702: january,
		});
		expect((await closes(w)).map((c) => c.projects)).toEqual([
			{ [w.project]: w.viaje },
			{},
			{},
			{ [w.project]: w.viaje },
			{ [w.project]: null },
		]);
	});

	it("does so for every month of a book that has no close, and for each project you are taken off", async () => {
		const w = await bariloche();
		await adminDb.monthClose.deleteMany({ where: { bookId: w.bookId } });
		// Another trip counts in Otros: 10,000 in December, which January's To assign pays.
		const other = await project(w, w.otros);
		await cost(w, other, 10_000, "2026-12-10");
		vi.setSystemTime(JANUARY);
		await takeOff(w);
		await takeOff(w, other);
		expect(await leftOf(w)).toEqual({
			months: {
				202609: { [w.project]: w.viaje },
				202612: { [w.project]: w.viaje, [other]: w.otros },
			},
		});
		await getMonth(w.userId);
		expect(await months(w, JANUARY)).toEqual({
			...book(KEPT, [130_000, 100_000, -10_000, 600_000]),
			202701: [130_000, 100_000, 0, 590_000],
		});
	});

	it("keeps both when two people take you off two projects at once", async () => {
		const w = await bariloche();
		vi.setSystemTime(JANUARY);
		await holdLock(
			(tx) => lockBook(tx, w.bookId),
			async (tx) => {
				await tx.budgetBook.update({
					where: { id: w.bookId },
					data: { leftProjects: { months: { 202612: { other: w.otros } } } },
				});
			},
			() => takeOff(w),
		);
		expect(await leftOf(w)).toEqual({
			months: { 202612: { other: w.otros, [w.project]: w.viaje } },
		});
	});

	it("goes by what a phone saw last of each project, also when the person is back on one", async () => {
		const w = await bariloche("category");
		const other = await project(w, null);
		await cost(w, other, 10_000, "2026-11-03");
		await cost(w, other, 10_000, "2026-12-03");
		await strip(w);
		await adminDb.projectParticipant.deleteMany({
			where: { projectId: other, participantId: w.userId },
		});
		vi.setSystemTime(JANUARY);
		const seen = (projectId: string, budgetEnvelopeId: string) => ({
			projectId,
			budgetRouting: "ENVELOPE" as const,
			budgetEnvelopeId,
		});
		await userTransaction(adminDb, w.userId, async (tx) => {
			const gone = [seen(w.project, w.viaje), seen(other, w.otros)];
			const filled = await fillClosedProjects(tx, w.userId, gone);
			if (!filled) throw new Error("no book");
			const ids = gone.map((g) => g.projectId);
			await keepInFinishedMonths(tx, filled, ids, JANUARY);
		});
		expect(await leftOf(w)).toEqual({
			months: { 202612: { [w.project]: w.viaje, [other]: w.otros } },
		});
		expect((await closes(w)).map((c) => c.projects)).toEqual([
			{ [w.project]: w.viaje },
			{},
			{ [other]: w.otros },
		]);
	});

	it("is stored beside what a phone noted, and nothing is stored when neither is left", async () => {
		const w = await bariloche();
		const seen = { m: { projectId: w.project, envelopeId: w.viaje } };
		const months = { 202612: { [w.project]: w.viaje } };
		const put = (part: object) =>
			userTransaction(adminDb, w.userId, (tx) => storeLeft(tx, w.bookId, part));
		await put({ seen });
		await put({ months });
		expect(await leftOf(w)).toEqual({ seen, months });
		await put({ seen: {} });
		expect(await leftOf(w)).toEqual({ months });
		await put({ months: {} });
		expect(await leftOf(w)).toBeNull();
	});

	it("keeps what it had when you are back on the project and taken off again", async () => {
		const w = await bariloche();
		vi.setSystemTime(JANUARY);
		await takeOff(w);
		await adminDb.projectParticipant.create({
			data: {
				projectId: w.project,
				participantType: "user",
				participantId: w.userId,
			},
		});
		await takeOff(w);
		await getMonth(w.userId);
		expect((await months(w, JANUARY))[202612]).toEqual(DECEMBER);
	});
});

describe("while their budget leaves the server", () => {
	/**
	 * In the order a turn-on locks (protection/turn-on.ts): the account first,
	 * then every row. `run` is waiting by the time the rows are locked, and must
	 * hold none of them.
	 */
	const duringTurnOn = (w: World, run: () => Promise<unknown>) =>
		holdLock(
			(tx) =>
				tx.$executeRaw`SELECT 1 FROM "user" WHERE id = ${w.userId} FOR NO KEY UPDATE`,
			async (tx) => {
				await tx.$executeRaw`SELECT 1 FROM envelope_category WHERE "bookId" = ${w.bookId} FOR UPDATE`;
				await tx.$executeRaw`SELECT 1 FROM month_close WHERE "bookId" = ${w.bookId} FOR UPDATE`;
				await tx.$executeRaw`SELECT 1 FROM project_participant WHERE "participantId" = ${w.userId} FOR NO KEY UPDATE`;
			},
			run,
		);

	it("somebody can be taken off a project, with closes to fill in", async () => {
		const w = await bariloche();
		await strip(w);
		await duringTurnOn(w, () => takeOff(w));
		expect(await routeOf(w)).toBeNull();
		await untouched(w, [180_000, 50_000, 0, 600_000]);
	});

	it("only the account the transaction runs as can be held", async () => {
		const w = await bariloche();
		await expect(
			userTransaction(adminDb, w.sam, (tx) => holdAccount(tx, w.userId)),
		).rejects.toThrow("not the account the transaction runs as");
	});

	it("a read fills in the closes", async () => {
		const w = await bariloche();
		await strip(w);
		await duringTurnOn(w, () => getMonth(w.userId));
		await untouched(w, [130_000, 100_000, 0, 600_000]);
	});

	it.each([
		["an archive", archive, [0, 100_000, 0, 730_000]],
		["a combine", combine, [0, 230_000, 0, 600_000]],
	] as const)("%s goes through", async (_what, change, december) => {
		const w = await bariloche();
		// Something to move before the project's setting is reached.
		await adminDb.envelopeCategory.updateMany({
			where: { bookId: w.bookId },
			data: { envelopeId: w.viaje },
		});
		await duringTurnOn(w, () => change(w));
		expect((await months(w))[202612]).toEqual(december);
	});
});

describe("a change of the setting", () => {
	it("first fills in closes that do not say where the project counted", async () => {
		const w = await bariloche();
		await strip(w);
		const { id } = await adminDb.projectParticipant.findFirstOrThrow({
			where: { projectId: w.project, participantId: w.userId },
		});
		await userTransaction(adminDb, w.userId, async (tx) => {
			await changeRoutes(tx, w.userId, [{ members: [id], ...BY_CATEGORY }]);
			expect(await hasBareClose(tx, w.bookId)).toBe(false);
		});
		await untouched(w, [180_000, 50_000, 0, 600_000]);
	});

	it("closes the finished months with the setting they had", async () => {
		const w = await bariloche();
		vi.setSystemTime(new Date("2027-01-02T15:00:00Z"));
		await route(w, BY_CATEGORY);
		const december = (await closes(w)).at(-1);
		expect(december).toMatchObject({
			month: 202612,
			projects: { [w.project]: w.viaje },
			left: { [w.viaje]: 130_000, [w.comida]: 100_000 },
		});
	});

	it("leaves the funding of a new Limits month to its first read", async () => {
		const w = await bariloche();
		await adminDb.budgetBook.update({
			where: { id: w.bookId },
			data: { fundingSource: "TARGETS", planFundFrom: 202612 },
		});
		await adminDb.envelope.update({
			where: { id: w.comida },
			data: {
				targetAmount: 200_000,
				targetMode: "SET_ASIDE",
				targetCadence: "MONTH",
			},
		});
		const funded = () =>
			adminDb.budgetMovement.count({
				where: { bookId: w.bookId, kind: "PLAN_FUND" },
			});
		await route(w, BY_CATEGORY);
		expect(await funded()).toBe(0);
		await getMonth(w.userId);
		expect(await funded()).toBeGreaterThan(0);
	});

	it("replaces what is there once it has the lock, not what it saw before", async () => {
		const w = await bariloche();
		const { value } = await holdLock(
			(tx) => lockBook(tx, w.bookId),
			async (tx) => {
				await tx.projectParticipant.updateMany({
					where: { projectId: w.project, participantId: w.userId },
					data: { budgetEnvelopeId: w.comida },
				});
			},
			() => route(w, BY_CATEGORY),
		);
		expect(value.previous).toEqual({
			routing: "ENVELOPE",
			envelopeId: w.comida,
		});
	});

	it("works without a budget", async () => {
		const w = await bariloche();
		await adminDb.projectParticipant.updateMany({
			where: { projectId: w.project },
			data: { budgetRouting: "CATEGORY", budgetEnvelopeId: null },
		});
		const { value } = await forUser(w.sam).apply(setProjectRoutingMutation, {
			projectId: w.project,
			routing: "NOT_IN_BUDGET",
			envelopeId: null,
		});
		expect(value).toMatchObject({
			routing: "NOT_IN_BUDGET",
			closedMonths: "kept",
		});
	});

	it("to not in the budget is for all time, says so, and comes back whole", async () => {
		const w = await bariloche();
		const { value } = await route(w, {
			routing: "NOT_IN_BUDGET",
			envelopeId: null,
		});
		expect(value.closedMonths).toBe("changed");
		await getMonth(w.userId);
		expect(await months(w)).toEqual(
			book([300_000, 100_000, 0, 600_000], [300_000, 100_000, 0, 600_000]),
		);
		const back = await route(w, { routing: "ENVELOPE", envelopeId: w.viaje });
		expect(back.value.closedMonths).toBe("changed");
		await getMonth(w.userId);
		expect(await months(w)).toEqual(BEFORE);
	});

	describe("to not in the budget says that closed months changed only when one holds something of the project", () => {
		const out = { routing: "NOT_IN_BUDGET" as const, envelopeId: null };
		const said = async (w: World, projectId: string) =>
			(
				await forUser(w.userId).apply(setProjectRoutingMutation, {
					projectId,
					...out,
				})
			).value.closedMonths;
		/** You paid Sam in the project, on November 3 or on the day the payment says. */
		const paid = async (w: World, projectId: string, paidOn: string | null) => {
			const you = { payerType: "user", payerId: w.userId } as const;
			const sam = { payeeType: "user", payeeId: w.sam } as const;
			const payment =
				paidOn &&
				(await adminDb.payment.create({
					data: {
						id: randomUUID(),
						...you,
						...sam,
						amount: 10_000,
						currency: "ARS",
						paidOn: new Date(`${paidOn}T00:00:00Z`),
						recordedByType: "user",
						recordedById: w.userId,
						status: "FINALIZED",
					},
				}));
			const at = new Date(payment ? "2026-12-03" : "2026-11-03T15:00:00Z");
			await adminDb.settlement.create({
				data: {
					projectId,
					fromParticipantType: "user",
					fromParticipantId: w.userId,
					toParticipantType: "user",
					toParticipantId: w.sam,
					amount: 10_000,
					currency: "ARS",
					status: "FINALIZED",
					initiatedAt: at,
					settledAt: at,
					...(payment && { paymentGroupId: payment.id }),
				},
			});
		};

		/** November 3, with your share of it as `yours` leaves it. */
		const inNovember = async (
			w: World,
			p: string,
			yours: (mine: {
				transactionId: string;
				participantId: string;
			}) => Promise<unknown>,
		) => {
			const id = await cost(w, p, 10_000, "2026-11-03");
			await yours({ transactionId: id, participantId: w.userId });
			return id;
		};

		it.each([
			["a project with no cost", "kept", async () => {}],
			[
				"a share in the open month",
				"kept",
				(w: World, p: string) => cost(w, p, 10_000, "2026-12-03"),
			],
			[
				"a share in a closed month",
				"changed",
				(w: World, p: string) => cost(w, p, 10_000, "2026-11-03"),
			],
			[
				"a share there that you rejected",
				"kept",
				(w: World, p: string) =>
					inNovember(w, p, (where) =>
						adminDb.splitParticipant.updateMany({
							where,
							data: { verificationStatus: "REJECTED" },
						}),
					),
			],
			[
				"only Sam's share there, of a cost you paid",
				"changed",
				async (w: World, p: string) => {
					const id = await inNovember(w, p, (where) =>
						adminDb.splitParticipant.deleteMany({ where }),
					);
					await adminDb.sharedTransaction.update({
						where: { id },
						data: { paidById: w.userId },
					});
				},
			],
			[
				"only a payment there",
				"changed",
				(w: World, p: string) => paid(w, p, null),
			],
			[
				// The 1st at 00:00 UTC is still November 30 in Buenos Aires.
				"a payment dated the first day of the open month",
				"kept",
				(w: World, p: string) => paid(w, p, "2026-12-01"),
			],
			[
				"a payment dated the last day of the closed one",
				"changed",
				(w: World, p: string) => paid(w, p, "2026-11-30"),
			],
		] as const)("%s: %s", async (_what, answer, seed) => {
			const w = await bariloche();
			await adminDb.budgetBook.update({
				where: { id: w.bookId },
				data: { timeZone: "America/Argentina/Buenos_Aires" },
			});
			const other = await project(w, null);
			await seed(w, other);
			await getMonth(w.userId);
			expect(await said(w, other)).toBe(answer);
		});
	});

	it("a late cost of a closed month still counts in the archived envelope", async () => {
		const w = await bariloche();
		await archive(w);
		await getMonth(w.userId);
		await cost(w, w.project, 30_000, "2026-09-20");
		await getMonth(w.userId);
		// Viaje closes September with 180,000 - 30,000 and has had its 130,000 taken out.
		expect(await months(w)).toEqual(
			book([150_000, 100_000, 0, 600_000], [-30_000, 100_000, 0, 730_000]),
		);
		expect((await closes(w))[0]?.revision).toBe(2);
	});
});

describe("a phone without protection", () => {
	type Month = Awaited<ReturnType<typeof getMonth>>;
	/** Every envelope of a month and its figures, and what Comida and To assign hold in pesos. */
	const shown = (w: World, dto: Month | undefined) => {
		const envelopes = dto?.groups.flatMap((g) => g.envelopes) ?? [];
		return {
			all: envelopes.map((e) => [e.id, e.assigned, e.activity, e.left]),
			comida: (envelopes.find((e) => e.id === w.comida)?.left.minor ?? 0) / 100,
			toAssign: (dto?.toAssign.amount.minor ?? 0) / 100,
		};
	};
	async function onPhone(w: World, month: number) {
		const store = await engineStoreOf(w.userId, { budget: true });
		const source = storeBookSource(store, { userId: w.userId });
		const view = await monthViewFrom(
			monthSourceOf(store, undefined, source),
			NOW,
			month,
		);
		return shown(w, view?.dto);
	}

	it.each([
		["an archive", archive, [100_000, 730_000]],
		["a combine", combine, [230_000, 600_000]],
		["by category", (w: World) => route(w, BY_CATEGORY), [50_000, 600_000]],
	] as const)(
		"shows the server's months after %s",
		async (_what, change, december) => {
			const w = await bariloche();
			await change(w);
			for (const month of [...CLOSED, 202612]) {
				const server = shown(w, await getMonth(w.userId, month));
				expect(await onPhone(w, month)).toEqual(server);
				expect([server.comida, server.toAssign]).toEqual(
					month === 202612 ? december : [100_000, 600_000],
				);
			}
		},
	);
});

/**
 * What the update finds: the edit was made when a change moved closed months
 * too, so September says by category and the edit does not say it kept them.
 */
describe("the undo of a change from before closes kept this", () => {
	async function moved(w: World) {
		await getMonth(w.userId);
		const [september] = await closes(w);
		expect(september?.projects).toEqual({ [w.project]: null });
		// 300,000 in Viaje and 100,000 - 120,000 in Comida.
		expect((await months(w))[202609]).toEqual([300_000, -20_000, 0, 600_000]);
	}
	async function back(w: World) {
		await getMonth(w.userId);
		expect(await months(w)).toEqual(BEFORE);
		expect((await closes(w))[0]?.projects).toEqual({ [w.project]: w.viaje });
	}
	const old = async (w: World, id: string) => {
		await strip(w);
		await adminDb.$executeRaw`UPDATE envelope_change SET before = before - 'routesKept' WHERE id = ${id}`;
	};

	it("of an archive takes the closed months back too", async () => {
		const w = await bariloche();
		const { value } = await archive(w);
		await old(w, value.changeId);
		await moved(w);
		await undo(w, value.changeId);
		await back(w);
	});

	it("of a combine takes the closed months back too", async () => {
		const w = await bariloche();
		const { value } = await combine(w);
		await old(w, value.changeId);
		await getMonth(w.userId);
		expect((await closes(w))[0]?.projects).toEqual({ [w.project]: w.comida });
		await undo(w, value.changeId);
		await back(w);
	});

	it("of a routing takes the closed months of that project back too, and no other's", async () => {
		const w = await bariloche();
		const { value } = await route(w, BY_CATEGORY);
		await strip(w);
		await moved(w);
		await adminDb.$executeRaw`
			UPDATE month_close SET summary = jsonb_set(summary, '{projects,other}', 'null')
			WHERE "bookId" = ${w.bookId} AND month = 202609`;
		const undone = await forUser(w.userId).apply(undoProjectRoutingMutation, {
			projectId: w.project,
			...value.previous,
		});
		expect(undone.value.closedMonths).toBe("changed");
		await getMonth(w.userId);
		expect(await months(w)).toEqual(BEFORE);
		expect((await closes(w))[0]?.projects).toEqual({
			[w.project]: w.viaje,
			other: null,
		});
	});
});
