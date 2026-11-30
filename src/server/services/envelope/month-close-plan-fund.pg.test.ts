/**
 * PLAN_FUND of a Limits book, as the server writes it today (PR0 of
 * docs/roadmap/slice-device-month-close.md). Behavior is pinned, not chosen.
 * Real Postgres, frozen clock, ARS book at blue, Buenos Aires, start day 1,
 * set up Oct 1. Minor units are centavos; the PLAN_FUND `amount` column is
 * decimal ARS text ("400000" is 40,000,000 centavos).
 *
 * Targets (Set aside, Monthly): Rent 400,000.00 (40,000,000), Dining 200,000.00
 * (20,000,000). Limits leftovers Return, so every month starts at the target.
 * Starting money 1,000,000.00 (100,000,000). A funded month assigns
 * 60,000,000 from To assign.
 *
 * Funding rule (month-close.service.ts needsFunding): the current month is
 * funded when it is not before planFundFrom and has no PLAN_FUND row at all.
 * It is checked on every read, so it also funds mid-month.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { forUser } from "~/server/services/preview";
import { adminDb } from "~/test/pg-harness";
import {
	ARS_RATES,
	arsWorld,
	closeAt,
	closesOf,
	installRates,
	OCT_1,
	planFundRows,
	removeRates,
	spend,
	stampMarks,
	type World,
} from "./__tests__/close-world";
import { setLimitMutation, setStyleMutation } from "./book.mutation";
import { setTargetMutation } from "./crud.mutation";
import { undoMovements } from "./movement.mutation";
import { getMonth, getMonthSummary } from "./read.service";

const TARGETS = { Rent: 40_000_000, Dining: 20_000_000 } as const;

beforeAll(async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(OCT_1);
	await installRates(ARS_RATES);
});

afterAll(async () => {
	vi.useRealTimers();
	await removeRates(ARS_RATES);
});

const limitsBook = (targets: Record<string, number> = TARGETS) =>
	arsWorld({ style: "LIMITS", targets });

const leftOf = (m: Awaited<ReturnType<typeof getMonth>>, id: string) =>
	m?.groups.flatMap((g) => g.envelopes).find((e) => e.id === id)?.left.minor;

/** What each PLAN_FUND row gave, as [envelope name, signed centavos], in the order given. */
function funding(w: World, rows: Awaited<ReturnType<typeof planFundRows>>) {
	const name = new Map(Object.entries(w.env).map(([n, id]) => [id, n]));
	return rows.map((r) => [
		name.get((r.toEnvelopeId ?? r.fromEnvelopeId) as string),
		(r.toEnvelopeId ? 1 : -1) * Math.round(Number(r.amount) * 100),
	]);
}

/** Sets a Monthly Set aside target of `minor` centavos on an envelope, at the frozen instant `at`. */
function setTarget(
	w: World,
	at: string,
	name: "Dining" | "Rent",
	minor: number,
) {
	vi.setSystemTime(new Date(at));
	return forUser(w.userId).apply(setTargetMutation, {
		id: randomUUID(),
		envelopeId: w.env[name] as string,
		kind: "MONTHLY",
		target: {
			kind: "MONTHLY",
			amountMinor: minor,
			mode: "SET_ASIDE",
			cadence: "MONTH",
		},
	});
}

describe("a Limits book funds each month from its targets", () => {
	it("setup funds October in one batch: Rent 40,000,000 and Dining 20,000,000, To assign 40,000,000", async () => {
		const w = await limitsBook();
		const rows = await planFundRows(w, 202610);
		expect(funding(w, rows).sort()).toEqual([
			["Dining", 20_000_000],
			["Rent", 40_000_000],
		]);
		expect(new Set(rows.map((r) => r.batchId)).size).toBe(1);
		expect(
			rows.every((r) => r.batchId !== null && r.fromEnvelopeId === null),
		).toBe(true);
		expect(rows.every((r) => r.actorUserId === w.userId)).toBe(true);
		const book = await adminDb.budgetBook.findUniqueOrThrow({
			where: { id: w.bookId },
		});
		expect(book).toMatchObject({
			style: "LIMITS",
			fundingSource: "TARGETS",
			planFundFrom: null,
		});
		const oct = await getMonth(w.userId, undefined, OCT_1);
		expect(oct?.toAssign.amount.minor).toBe(40_000_000);
	});

	it("the first read of November closes October and funds November in the same call: both targets again (October's Left returned), one new batch", async () => {
		const w = await limitsBook();
		const october = await planFundRows(w, 202610);
		const run = await closeAt(w, new Date("2026-11-02T15:00:00Z"));
		expect(run).toEqual({
			closed: [202610],
			late: [],
			revised: [],
			funded: 2,
		});
		const nov = await planFundRows(w, 202611);
		expect(funding(w, nov).sort()).toEqual([
			["Dining", 20_000_000],
			["Rent", 40_000_000],
		]);
		const batches = new Set(nov.map((r) => r.batchId));
		expect(batches.size).toBe(1);
		expect(batches.has(october[0]?.batchId ?? null)).toBe(false);
		// October's rows are untouched.
		expect(await planFundRows(w, 202610)).toHaveLength(2);
		// A second read funds nothing more.
		expect((await closeAt(w, new Date("2026-11-02T16:00:00Z"))).funded).toBe(0);
		expect(await planFundRows(w, 202611)).toHaveLength(2);
		// 100,000,000 - 60,000,000 (Oct) - 60,000,000 (Nov) + 60,000,000 returned.
		const m = await getMonth(
			w.userId,
			undefined,
			new Date("2026-11-02T15:00:00Z"),
		);
		expect(m?.toAssign.amount.minor).toBe(40_000_000);
		expect(leftOf(m, w.env.Dining as string)).toBe(20_000_000);
	});
});

describe("planFundFrom: a switch to Limits funds from the next month", () => {
	it("switched Oct 11: October gets no funding, November's first read funds it, planFundFrom stays 202611, December funds again", async () => {
		// A Flex book with the two targets set on Oct 2 and nothing assigned: October has needs, but Flex plan funds no month.
		const w = await arsWorld();
		await setTarget(w, "2026-10-02T15:00:00Z", "Rent", TARGETS.Rent);
		await setTarget(w, "2026-10-02T15:00:00Z", "Dining", TARGETS.Dining);
		expect(await planFundRows(w)).toEqual([]);
		vi.setSystemTime(new Date("2026-10-11T15:00:00Z"));
		await forUser(w.userId).apply(setStyleMutation, {
			id: randomUUID(),
			style: "LIMITS",
			leftovers: "STYLE_DEFAULT",
		});
		const book = () =>
			adminDb.budgetBook.findUniqueOrThrow({ where: { id: w.bookId } });
		expect(await book()).toMatchObject({
			style: "LIMITS",
			fundingSource: "TARGETS",
			planFundFrom: 202611,
		});

		// Before planFundFrom: any number of October reads fund nothing, though October has 60,000,000 of needs, and To assign stays whole.
		for (const day of ["12", "20", "31"])
			expect(
				(await closeAt(w, new Date(`2026-10-${day}T15:00:00Z`))).funded,
			).toBe(0);
		expect(await planFundRows(w)).toEqual([]);
		const oct = await getMonth(
			w.userId,
			undefined,
			new Date("2026-10-31T15:00:00Z"),
		);
		expect(oct?.toAssign.amount.minor).toBe(100_000_000);

		// From planFundFrom on: November funds on its first read, once. October's 60,000,000 returns (Return since the switch), so To assign is 100,000,000 - 60,000,000 (Oct) - 60,000,000 (Nov) + 60,000,000.
		const nov = new Date("2026-11-02T15:00:00Z");
		expect(await closeAt(w, nov)).toMatchObject({
			closed: [202610],
			funded: 2,
		});
		expect(funding(w, await planFundRows(w, 202611)).sort()).toEqual([
			["Dining", 20_000_000],
			["Rent", 40_000_000],
		]);
		expect((await closeAt(w, nov)).funded).toBe(0);
		expect(
			(await getMonth(w.userId, undefined, nov))?.toAssign.amount.minor,
		).toBe(40_000_000);
		// The switch's date stays on the book; later months fund as usual.
		expect((await book()).planFundFrom).toBe(202611);
		expect(await closeAt(w, new Date("2026-12-02T15:00:00Z"))).toMatchObject({
			closed: [202611],
			funded: 2,
		});
		expect(await planFundRows(w, 202612)).toHaveLength(2);
	});
});

describe("a month with zero PLAN_FUND rows funds mid-month when a need appears", () => {
	it("no targets at setup write no row; reads keep finding none; a target set on Oct 6 is funded on the next read, once; a second target set later is not", async () => {
		const w = await limitsBook({});
		expect(await planFundRows(w)).toEqual([]);
		// Every read runs the funding check and writes nothing, with no need to fund.
		expect((await closeAt(w, new Date("2026-10-05T15:00:00Z"))).funded).toBe(0);
		expect(await planFundRows(w)).toEqual([]);

		await setTarget(w, "2026-10-06T15:00:00Z", "Dining", 20_000_000);
		// The edit itself funds nothing: funding waits for the next read.
		expect(await planFundRows(w)).toEqual([]);
		const next = await closeAt(w, new Date("2026-10-07T15:00:00Z"));
		expect(next.funded).toBe(1);
		expect(funding(w, await planFundRows(w, 202610))).toEqual([
			["Dining", 20_000_000],
		]);
		const m = await getMonth(
			w.userId,
			undefined,
			new Date("2026-10-07T15:00:00Z"),
		);
		expect(leftOf(m, w.env.Dining as string)).toBe(20_000_000);
		expect(m?.toAssign.amount.minor).toBe(80_000_000);

		// October now has a PLAN_FUND row, so a target set after it is not funded this month.
		await setTarget(w, "2026-10-08T15:00:00Z", "Rent", 40_000_000);
		expect((await closeAt(w, new Date("2026-10-09T15:00:00Z"))).funded).toBe(0);
		expect(funding(w, await planFundRows(w, 202610))).toEqual([
			["Dining", 20_000_000],
		]);
		const rent = await getMonth(
			w.userId,
			undefined,
			new Date("2026-10-09T15:00:00Z"),
		);
		expect(leftOf(rent, w.env.Rent as string)).toBe(0);

		// November funds both.
		expect((await closeAt(w, new Date("2026-11-02T15:00:00Z"))).funded).toBe(2);
		expect(funding(w, await planFundRows(w, 202611)).sort()).toEqual([
			["Dining", 20_000_000],
			["Rent", 40_000_000],
		]);
	});
});

describe("a limit change after an undo funds against the net funded amount", () => {
	it("Dining funded 20,000,000; limit 25,000,000 then undone; limit 22,000,000 writes +2,000,000 (not -3,000,000)", async () => {
		const w = await limitsBook();
		const now = new Date("2026-10-03T15:00:00Z");
		vi.setSystemTime(now);
		const setLimit = (amountMinor: number) => {
			const id = randomUUID();
			return {
				id,
				run: () =>
					forUser(w.userId).apply(setLimitMutation, {
						id,
						envelopeId: w.env.Dining as string,
						amountMinor,
						scope: "THIS_MONTH",
					}),
			};
		};
		const up = setLimit(25_000_000);
		const first = await up.run();
		expect(first.value.previous).toEqual({
			minor: 20_000_000,
			currency: "ARS",
		});
		// Largest first: the frozen clock gives every row one createdAt, so write order is not readable.
		const dining = async () =>
			funding(
				w,
				(await planFundRows(w, 202610)).filter(
					(r) => (r.toEnvelopeId ?? r.fromEnvelopeId) === w.env.Dining,
				),
			).sort((a, b) => Number(b[1]) - Number(a[1]));
		expect(await dining()).toEqual([
			["Dining", 20_000_000],
			["Dining", 5_000_000],
		]);

		await forUser(w.userId).apply(undoMovements, {
			id: randomUUID(),
			target: { movementId: up.id },
		});
		// The undo is an UNDO row that points at the delta (revertsId); the delta stays a PLAN_FUND row.
		const undo = await adminDb.budgetMovement.findMany({
			where: { bookId: w.bookId, kind: "UNDO" },
		});
		expect(
			undo.map((r) => [r.revertsId, r.fromEnvelopeId, Number(r.amount)]),
		).toEqual([[up.id, w.env.Dining, 50_000]]);
		expect(
			leftOf(await getMonth(w.userId, undefined, now), w.env.Dining as string),
		).toBe(20_000_000);

		const down = setLimit(22_000_000);
		const second = await down.run();
		// Funded net of the undone delta: 20,000,000, not the 25,000,000 the PLAN_FUND rows add up to.
		expect(second.value.previous).toEqual({
			minor: 20_000_000,
			currency: "ARS",
		});
		expect(second.value.envelopes).toEqual([
			{
				id: w.env.Dining,
				before: { minor: 20_000_000, currency: "ARS" },
				after: { minor: 22_000_000, currency: "ARS" },
			},
		]);
		expect(await dining()).toEqual([
			["Dining", 20_000_000],
			["Dining", 5_000_000],
			["Dining", 2_000_000],
		]);
		expect(
			leftOf(await getMonth(w.userId, undefined, now), w.env.Dining as string),
		).toBe(22_000_000);
	});
});

describe("a revision never touches PLAN_FUND rows", () => {
	it("October revised after its window leaves November's funding rows as they were: same ids, same amounts, nothing refunded", async () => {
		const w = await limitsBook();
		await closeAt(w, new Date("2026-11-02T15:00:00Z"));
		const before = await planFundRows(w);
		expect(before).toHaveLength(4);
		const view = async () =>
			(await getMonth(w.userId, undefined, new Date("2026-11-20T15:00:00Z")))
				?.toAssign.amount.minor;
		expect(await view()).toBe(40_000_000);

		// A 30,000.00 Dining dinner dated Oct 30, made Nov 20: after October's window.
		vi.setSystemTime(new Date("2026-11-20T15:00:00Z"));
		await spend(w, {
			amount: "30000",
			currency: "ARS",
			date: "2026-10-30T15:00:00Z",
			categoryName: "Dining",
		});
		await stampMarks(w, new Date("2026-11-20T15:00:00Z"));
		const run = await closeAt(w, new Date("2026-11-20T15:00:00Z"));
		expect(run).toEqual({ closed: [], late: [], revised: [202610], funded: 0 });
		const oct = await getMonthSummary(
			w.userId,
			202610,
			new Date("2026-11-20T15:00:00Z"),
		);
		expect(oct?.revision).toBe(2);
		expect(
			oct?.summary.envelopes.find((e) => e.id === w.env.Dining)?.left,
		).toBe(17_000_000);

		const after = await planFundRows(w);
		expect(
			after.map((r) => [
				r.id,
				r.month,
				r.toEnvelopeId,
				String(r.amount),
				r.batchId,
			]),
		).toEqual(
			before.map((r) => [
				r.id,
				r.month,
				r.toEnvelopeId,
				String(r.amount),
				r.batchId,
			]),
		);
		// What changed is To assign: October returns 57,000,000 instead of 60,000,000, and November's plan stays 60,000,000.
		expect(await view()).toBe(37_000_000);
		expect(await closesOf(w)).toHaveLength(1);
	});
});
