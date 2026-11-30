/**
 * The device's month close against the server's (PR2 of
 * docs/roadmap/slice-device-month-close.md). Each vector runs the real server
 * close (ensureMonthsClosed, through RLS) on a book, and the engine's
 * bookMonthClose over a device store made from the same rows the way a pull
 * makes it (engineStoreOf with the budget block). The two must agree on the
 * summary, the checkpoint (the print included, which the device computes with
 * the domain's sha256 and the server with node:crypto), the revision, the
 * late-entry count, the recalculation and the PLAN_FUND rows.
 *
 * ARS book (blue 1,545 per USD, dated Sep 1), Buenos Aires (UTC-3), start
 * day 1, set up Oct 1. October's late window ends Nov 7, November's Dec 7.
 * Minor units (centavos). The clock is frozen; a device's `changedAt` for a
 * change is the server's mark `createdAt` (decision 5, deliberate change).
 *
 * The rolloverBook is PR0's: Dining Carry (Left 18,455,000 in October),
 * Rent Return, Groceries Sweep into Everything else, a USD 10 row at blue,
 * and USD 20 fronted for Paz in November (held 3,090,000 at 20 x 1,545).
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { monthCloseSummarySchema } from "~/lib/schemas/envelope";
import { forUser } from "~/server/services/preview";
import { engineStoreOf } from "~/test/engine-store";
import { adminDb } from "~/test/pg-harness";
import { Prisma } from "~prisma";
import type { PendingEntry } from "../../../../packages/engine/src/device/pending";
import { readOverlaid } from "../../../../packages/engine/src/device/pending";
import type { ExpenseRow } from "../../../../packages/engine/src/expenses";
import {
	bookMonthClose,
	type ChangeMark,
	type MonthClosePass,
	type MonthCloseRecord,
	withoutText,
} from "../../../../packages/engine/src/index";
import {
	ARS_RATES,
	arsDiningBook,
	arsWorld,
	assign,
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
import { readCheckpoint } from "./checkpoint";
import { recalcSchema } from "./close-rows";
import { setTargetMutation } from "./crud.mutation";

const NOV_1 = new Date("2026-11-01T15:00:00Z");
const NOV_2 = new Date("2026-11-02T15:00:00Z");
const NOV_20 = new Date("2026-11-20T15:00:00Z");

beforeAll(async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(OCT_1);
	await installRates(ARS_RATES);
});

afterAll(async () => {
	vi.useRealTimers();
	await removeRates(ARS_RATES);
});

/** The device store as a pull at `clock` leaves it (the block is the server's read at that clock). */
async function deviceAt(w: World, clock: Date) {
	vi.setSystemTime(clock);
	return engineStoreOf(w.userId, { budget: true });
}

type CloseRow = Awaited<ReturnType<typeof closesOf>>[number];

/**
 * A server close as a sealed close record. `closedAt` is the frozen instant
 * the close ran at: the column holds the database's real clock, which the
 * frozen tests cannot set, and a real server stamps both alike.
 */
function recordOf(r: CloseRow, closedAt: Date): MonthCloseRecord {
	const recalc = recalcSchema.safeParse(r.recalc);
	return {
		month: r.month,
		closedAt: closedAt.toISOString(),
		revision: r.revision,
		summary: monthCloseSummarySchema.parse(r.summary),
		checkpoint: readCheckpoint(r.checkpoint),
		recalc: recalc.success ? recalc.data : null,
		lateEntries: r.lateEntries,
		marksThrough: null,
	};
}

const recordsOf = async (w: World, closedAt: Date) =>
	(await closesOf(w)).map((r) => recordOf(r, closedAt));

/** The book's pending marks, with the server's createdAt as the device's changedAt. */
async function marksOf(w: World): Promise<ChangeMark[]> {
	const rows = await adminDb.budgetDirty.findMany({
		where: { bookId: w.bookId },
		orderBy: { id: "asc" },
	});
	return rows.map((m) => ({
		fromMonth: m.fromMonth,
		changedAt: m.createdAt.toISOString(),
	}));
}

/**
 * Own rows dated in October first written after `closedAt`, counted from the
 * rows themselves: the stand-in for the sealed records' own count.
 */
const lateOctoberRows = (w: World, closedAt: Date) =>
	adminDb.expense.count({
		where: {
			userId: w.userId,
			date: {
				gte: new Date("2026-10-01T03:00:00Z"),
				lt: new Date("2026-11-01T03:00:00Z"),
			},
			createdAt: { gt: closedAt },
		},
	});

/** Runs the device close over a fresh pull at `clock`; `closes` and `marks` are what the device holds. */
async function deviceClose(
	w: World,
	clock: Date,
	p: {
		closes?: readonly MonthCloseRecord[];
		marks?: readonly ChangeMark[];
		lateEntries?: (month: number, closedAt: string) => number;
		store?: Awaited<ReturnType<typeof deviceAt>>;
	} = {},
): Promise<MonthClosePass> {
	const store = p.store ?? (await deviceAt(w, clock));
	return bookMonthClose({
		store,
		userId: w.userId,
		at: clock,
		changeId: "device-chg",
		closes: p.closes ?? [],
		marks: p.marks ?? [],
		lateEntries: p.lateEntries ?? (() => 0),
	});
}

const closesAfter = (
	pass: MonthClosePass,
	prior: readonly MonthCloseRecord[] = [],
) => {
	const byMonth = new Map(prior.map((c) => [c.month, c]));
	for (const c of pass.firstCloses) byMonth.set(c.month, c);
	for (const u of pass.updates) byMonth.set(u.close.month, u.close);
	return [...byMonth.values()].sort((a, b) => a.month - b.month);
};

const json = <T>(v: T): T => JSON.parse(JSON.stringify(v));

/** A summary with its lists in one order: the order of rows is the store's or the database's, never a figure (summaryDiffers sorts too). */
const ordered = (summary: unknown, maskPeople: boolean) => {
	const s = json(summary) as {
		envelopes: Array<{ id: string }>;
		held: Array<{ counterparty: string; currency: string }>;
	};
	const by = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
	const held = s.held.map((h) =>
		maskPeople ? { ...h, counterparty: "<person>" } : h,
	);
	return {
		...s,
		envelopes: [...s.envelopes].sort((x, y) => by(x.id, y.id)),
		held: held.sort((x, y) =>
			by(x.counterparty + x.currency, y.counterparty + y.currency),
		),
	};
};

/**
 * What the two closes must agree on; the recalculation's id differs (each side
 * mints its own). `maskPeople`: the device names a person by the budget
 * block's opaque key (p1, per block) where the server names the id, and the
 * print hashes those keys, so a book with shared costs differs there until K7
 * settles what a sealed close may hold (see the it.fails below).
 */
function expectSameCloses(
	device: readonly MonthCloseRecord[],
	server: readonly CloseRow[],
	maskPeople = false,
) {
	expect(device.map((c) => c.month)).toEqual(server.map((r) => r.month));
	device.forEach((d, i) => {
		const s = server[i] as CloseRow;
		expect(ordered(d.summary, maskPeople)).toEqual(
			ordered(s.summary, maskPeople),
		);
		const print = (c: unknown) =>
			maskPeople ? { ...(c as object), print: "<print>" } : c;
		expect(print(json(d.checkpoint))).toEqual(print(s.checkpoint));
		expect(d.revision).toBe(s.revision);
		expect(d.lateEntries).toBe(s.lateEntries);
		const mask = (r: unknown) =>
			r === null || r === undefined
				? null
				: { ...(r as object), changeId: "masked" };
		expect(mask(d.recalc)).toEqual(mask(s.recalc));
	});
}

const envelopeOf = (c: MonthCloseRecord, id: string) =>
	c.summary.envelopes.find((e) => e.id === id);

/** PR0's rollover book: Carry, Return and Sweep, a USD row, and Paz's USD 20. */
async function rolloverBook() {
	const w = await arsWorld();
	await adminDb.envelope.update({
		where: { id: w.env.Rent },
		data: { leftoverRule: "RETURN" },
	});
	await adminDb.envelope.update({
		where: { id: w.env.Groceries },
		data: {
			leftoverRule: "SWEEP",
			leftoverSweepToId: w.env["Everything else"],
		},
	});
	await assign(w, 202610, "Dining", "300000");
	await assign(w, 202610, "Rent", "400000");
	await assign(w, 202610, "Groceries", "200000");
	const row = (
		amount: string,
		currency: string,
		date: string,
		categoryName?: string,
	) => spend(w, { amount, currency, date, categoryName });
	await row("100000", "ARS", "2026-10-12T15:00:00Z", "Dining");
	await row("10", "USD", "2026-10-13T15:00:00Z", "Dining");
	await row("250000", "ARS", "2026-10-05T15:00:00Z", "Rent");
	await row("50000", "ARS", "2026-10-20T15:00:00Z", "Groceries");
	await row("20000", "ARS", "2026-10-25T15:00:00Z");
	await row("10000", "ARS", "2026-11-05T15:00:00Z", "Dining");
	const paz = await adminDb.shadowProfile.create({
		data: { createdById: w.userId, name: "Paz" },
	});
	await adminDb.sharedTransaction.create({
		data: {
			description: "Dinner for Paz",
			amount: new Prisma.Decimal(20),
			currency: "USD",
			date: new Date("2026-11-10T15:00:00Z"),
			paidByType: "user",
			paidById: w.userId,
			createdByType: "user",
			createdById: w.userId,
			splitParticipants: {
				create: [
					{
						participantType: "shadow",
						participantId: paz.id,
						shareAmount: new Prisma.Decimal(20),
						verificationStatus: "ACCEPTED",
					},
				],
			},
		},
	});
	return { w, paz: paz.id };
}

describe("a first close: the device and the server close the same book the same way", () => {
	it("October and November of the rollover book: summary, links, held for Paz, checkpoint and print", async () => {
		const { w } = await rolloverBook();
		const dec = new Date("2026-12-02T15:00:00Z");
		const store = await deviceAt(w, dec);
		const device = await deviceClose(w, dec, { store });
		expect(device.firstCloses.map((c) => c.month)).toEqual([202610, 202611]);
		const [oct, nov] = device.firstCloses as [
			MonthCloseRecord,
			MonthCloseRecord,
		];
		// Hand-derived (PR0's header): Dining 30,000,000 - 11,545,000 = 18,455,000 carried.
		expect(envelopeOf(oct, w.env.Dining as string)).toMatchObject({
			activity: -11_545_000,
			left: 18_455_000,
			carried: 18_455_000,
		});
		expect(oct.summary.held).toEqual([]);
		// Paz's USD 20.00 held at blue (20 x 1,545 = 30,900.00); the device's name for Paz is the block's key.
		expect(nov.summary.held.map((h) => [h.currency, h.native, h.held])).toEqual(
			[["USD", 2_000, 3_090_000]],
		);
		expect(oct.checkpoint?.print).toMatch(/^[A-Za-z0-9_-]{43}$/);

		await closeAt(w, dec);
		const server = await closesOf(w);
		// October has no shared cost yet: equal to the byte, the print included.
		expectSameCloses(closesAfter(device).slice(0, 1), server.slice(0, 1));
		// November: every figure and the checkpoint equal; only the people's names and the print differ.
		expectSameCloses(closesAfter(device), server, true);
	});

	// The gap, kept visible: this passes while the two differ and fails the day
	// they are equal (K7), when it should become a plain equality.
	it.fails("with shared costs the device's November equals the server's to the byte, names and print included", async () => {
		const { w } = await rolloverBook();
		const dec = new Date("2026-12-02T15:00:00Z");
		const device = await deviceClose(w, dec);
		await closeAt(w, dec);
		expectSameCloses(closesAfter(device), await closesOf(w));
	});

	it("two devices with the same settled rows and different outbox overlays close alike, and like the server", async () => {
		const { w } = await arsDiningBook();
		const a = await deviceAt(w, NOV_1);
		const b = await deviceAt(w, NOV_1);
		// Device B has queued a Dining dinner of ARS 20,000.00 dated Oct 25.
		const row = a.list("expenses")[0] as ExpenseRow;
		const queued = {
			...withoutText(row),
			id: "queued-dinner",
			amount: "20000",
			homeAmount: "20000",
			amountInUSD: "12.94",
			date: new Date("2026-10-25T15:00:00Z"),
			version: null,
		};
		const entry: PendingEntry = {
			clientId: "q1",
			entity: "expenses",
			targetId: "queued-dinner",
			payload: {},
			bookedAt: NOV_1.getTime(),
			changes: [
				{ table: "expenses", id: "queued-dinner", before: null, after: queued },
			],
			changed: [],
			parked: false,
		};
		// An overlay read of B sees the dinner; its settled rows do not hold it.
		expect(
			await readOverlaid(b, [entry], 0, (tx) =>
				tx.list("expenses").some((e) => e.id === "queued-dinner"),
			),
		).toBe(true);
		expect(b.list("expenses").some((e) => e.id === "queued-dinner")).toBe(
			false,
		);
		const passA = await deviceClose(w, NOV_1, { store: a });
		const passB = await deviceClose(w, NOV_1, { store: b });
		expect(passB).toEqual(passA);
		await closeAt(w, NOV_1);
		expectSameCloses(closesAfter(passA), await closesOf(w));
	});
});

describe("the late window", () => {
	/** October closed Nov 1; a Dining dinner of ARS 30,000.00 (3,000,000) dated Oct 30, made at `madeAt`. */
	async function lateDinner(madeAt: Date) {
		const { w } = await arsDiningBook();
		await closeAt(w, NOV_1);
		const closes = await recordsOf(w, NOV_1);
		vi.setSystemTime(madeAt);
		await spend(w, {
			amount: "30000",
			currency: "ARS",
			date: "2026-10-30T15:00:00Z",
			categoryName: "Dining",
		});
		await stampMarks(w, madeAt);
		return { w, closes, marks: await marksOf(w) };
	}

	it("made Nov 5 (inside), first read Nov 20: October updates in place with 1 late entry", async () => {
		const { w, closes, marks } = await lateDinner(
			new Date("2026-11-05T15:00:00Z"),
		);
		const store = await deviceAt(w, NOV_20);
		const late = await lateOctoberRows(
			w,
			((await closesOf(w))[0] as CloseRow).closedAt,
		);
		// Hand-derived: the one dinner.
		expect(late).toBe(1);
		const device = await deviceClose(w, NOV_20, {
			store,
			closes,
			marks,
			lateEntries: () => late,
		});
		expect(device.updates.map((u) => u.kind)).toEqual(["late"]);
		// Dining Left 20,000,000 - 3,000,000, one late entry, still revision 1.
		expect(
			envelopeOf(
				device.updates[0]?.close as MonthCloseRecord,
				w.env.Dining as string,
			)?.left,
		).toBe(17_000_000);
		expect(device.updates[0]?.close).toMatchObject({
			revision: 1,
			lateEntries: 1,
		});
		await closeAt(w, NOV_20);
		expectSameCloses(closesAfter(device, closes), await closesOf(w));
	});

	it("made Nov 8 (the day after it ends), first read Nov 20: revision 2 with Dining -3,000,000 and To assign 0 today", async () => {
		const { w, closes, marks } = await lateDinner(
			new Date("2026-11-08T15:00:00Z"),
		);
		const device = await deviceClose(w, NOV_20, { closes, marks });
		expect(device.updates.map((u) => u.kind)).toEqual(["revised"]);
		expect(device.updates[0]?.close.revision).toBe(2);
		expect(device.updates[0]?.close.recalc).toMatchObject({
			earliestMonth: 202610,
			toAssign: 0,
			envelopes: [{ id: w.env.Dining, delta: -3_000_000 }],
		});
		await closeAt(w, NOV_20);
		expectSameCloses(closesAfter(device, closes), await closesOf(w));
	});

	it("past 20 marks the server collapses them to one stamped now; the device collapses its own 21 the same way, 20 stay as they are", async () => {
		const edits = async (count: number) => {
			const { w } = await arsDiningBook();
			await closeAt(w, NOV_1);
			const closes = await recordsOf(w, NOV_1);
			vi.setSystemTime(new Date("2026-11-03T15:00:00Z"));
			for (let i = 0; i < count; i++) {
				await spend(w, {
					amount: "100",
					currency: "ARS",
					date: "2026-10-10T15:00:00Z",
					categoryName: "Dining",
				});
				// Marks of one millisecond from one transaction are one mark.
				await new Promise((r) => setTimeout(r, 4));
				// The first 20 are judged on Nov 3; a 21st write collapses them into one the database stamps with its real clock.
				if (i === 19) await stampMarks(w, new Date("2026-11-03T15:00:00Z"));
			}
			// The device's marks: each edit, made Nov 3 on its own clock.
			const marks = Array.from({ length: count }, () => ({
				fromMonth: 202610,
				changedAt: "2026-11-03T15:00:00.000Z",
			}));
			return { w, closes, marks };
		};
		for (const [count, kind, revision] of [
			[20, "late", 1],
			[21, "revised", 2],
		] as const) {
			const { w, closes, marks } = await edits(count);
			const late = await lateOctoberRows(
				w,
				((await closesOf(w))[0] as CloseRow).closedAt,
			);
			const device = await deviceClose(w, NOV_20, {
				closes,
				marks,
				lateEntries: () => late,
			});
			expect(device.updates.map((u) => [u.kind, u.close.revision])).toEqual([
				[kind, revision],
			]);
			await closeAt(w, NOV_20);
			expectSameCloses(closesAfter(device, closes), await closesOf(w));
		}
	});

	it("21 edits absorbed inside the window, then one more first read after it, fold in place on both", async () => {
		const { w } = await arsDiningBook();
		await closeAt(w, NOV_1);
		let held = await recordsOf(w, NOV_1);
		const marks: ChangeMark[] = [];
		const edit = async (count: number, madeAt: Date) => {
			vi.setSystemTime(madeAt);
			for (let i = 0; i < count; i++) {
				await spend(w, {
					amount: "100",
					currency: "ARS",
					date: "2026-10-10T15:00:00Z",
					categoryName: "Dining",
				});
				await new Promise((r) => setTimeout(r, 4));
			}
			await stampMarks(w, madeAt);
			marks.push(...(await marksOf(w)));
		};
		const closedAt = ((await closesOf(w))[0] as CloseRow).closedAt;
		const read = async (clock: Date) => {
			const late = await lateOctoberRows(w, closedAt);
			const device = await deviceClose(w, clock, {
				closes: held,
				marks: [...marks],
				lateEntries: () => late,
			});
			await closeAt(w, clock);
			held = closesAfter(device, held);
			expectSameCloses(held, await closesOf(w));
			return device;
		};
		// 14 edits Nov 2, read Nov 2 evening; 7 more Nov 3, read Nov 4: 21 changes, never 21 unread marks.
		await edit(14, new Date("2026-11-02T15:00:00Z"));
		expect(
			(await read(new Date("2026-11-02T20:00:00Z"))).updates.map((u) => u.kind),
		).toEqual(["late"]);
		await edit(7, new Date("2026-11-03T15:00:00Z"));
		expect(
			(await read(new Date("2026-11-04T15:00:00Z"))).updates.map((u) => u.kind),
		).toEqual(["late"]);
		// One more, made Nov 6 (inside the window), first read Nov 20 (after it).
		await edit(1, new Date("2026-11-06T15:00:00Z"));
		const last = await read(NOV_20);
		expect(last.updates.map((u) => [u.kind, u.close.revision])).toEqual([
			["late", 1],
		]);
		// 25,000,000... Dining: 30,000,000 - 10,000,000 - 22 x 10,000.
		expect(
			envelopeOf(held[0] as MonthCloseRecord, w.env.Dining as string)?.left,
		).toBe(19_780_000);
	});
});

describe("PLAN_FUND on a Limits book", () => {
	const limitsBook = (targets: Record<string, number>) =>
		arsWorld({ style: "LIMITS", targets });

	const setTarget = (
		w: World,
		at: string,
		name: "Dining" | "Rent",
		minor: number,
	) => {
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
	};

	/** [envelope id, centavos] of the month's PLAN_FUND rows, ordered by envelope. */
	const serverFunding = async (w: World, month: number) =>
		(await planFundRows(w, month))
			.map((r) => [r.toEnvelopeId, Math.round(Number(r.amount) * 100)] as const)
			.sort((x, y) => String(x[0]).localeCompare(String(y[0])));
	const deviceFunding = (pass: MonthClosePass) =>
		(pass.funding?.rows ?? [])
			.map((r) => [r.toEnvelopeId, r.minor] as const)
			.sort((x, y) => String(x[0]).localeCompare(String(y[0])));

	it("the turn of the month: October closes and November is funded with each target's need, as the server does", async () => {
		const w = await limitsBook({ Rent: 40_000_000, Dining: 20_000_000 });
		const store = await deviceAt(w, NOV_2);
		const device = await deviceClose(w, NOV_2, { store });
		expect(device.firstCloses.map((c) => c.month)).toEqual([202610]);
		expect(device.funding?.month).toBe(202611);
		// Hand-derived: targets 400,000.00 and 200,000.00.
		expect(deviceFunding(device)).toEqual(
			[
				[w.env.Dining, 20_000_000],
				[w.env.Rent, 40_000_000],
			].sort((x, y) => String(x[0]).localeCompare(String(y[0]))),
		);
		const run = await closeAt(w, NOV_2);
		expect(run).toMatchObject({ closed: [202610], funded: 2 });
		expect(deviceFunding(device)).toEqual(await serverFunding(w, 202611));
		expectSameCloses(closesAfter(device), await closesOf(w));
		// Funded now: a second pass over the new state funds nothing more.
		const again = await deviceClose(w, NOV_2, {
			closes: await recordsOf(w, NOV_2),
		});
		expect(again.funding).toBeNull();
	});

	it("mid-month: no row at setup, a target set Oct 6 is funded by the next read, once", async () => {
		const w = await limitsBook({});
		expect(
			(await deviceClose(w, new Date("2026-10-05T15:00:00Z"))).funding,
		).toEqual({
			month: 202610,
			rows: [],
		});
		await setTarget(w, "2026-10-06T15:00:00Z", "Dining", 20_000_000);
		const read = new Date("2026-10-07T15:00:00Z");
		const device = await deviceClose(w, read);
		expect(deviceFunding(device)).toEqual([[w.env.Dining, 20_000_000]]);
		expect((await closeAt(w, read)).funded).toBe(1);
		expect(deviceFunding(device)).toEqual(await serverFunding(w, 202610));
		// A target set after it is not funded this month, on either side.
		await setTarget(w, "2026-10-08T15:00:00Z", "Rent", 40_000_000);
		const later = new Date("2026-10-09T15:00:00Z");
		expect((await deviceClose(w, later)).funding).toBeNull();
		expect((await closeAt(w, later)).funded).toBe(0);
	});

	it("a revision after the window funds nothing and leaves November's rows as they were", async () => {
		const w = await limitsBook({ Rent: 40_000_000, Dining: 20_000_000 });
		await closeAt(w, NOV_2);
		const closes = await recordsOf(w, NOV_2);
		const rows = await serverFunding(w, 202611);
		vi.setSystemTime(NOV_20);
		await spend(w, {
			amount: "30000",
			currency: "ARS",
			date: "2026-10-30T15:00:00Z",
			categoryName: "Dining",
		});
		await stampMarks(w, NOV_20);
		const marks = await marksOf(w);
		const device = await deviceClose(w, NOV_20, { closes, marks });
		expect(device.updates.map((u) => u.kind)).toEqual(["revised"]);
		expect(device.funding).toBeNull();
		await closeAt(w, NOV_20);
		expect(await serverFunding(w, 202611)).toEqual(rows);
		expectSameCloses(closesAfter(device, closes), await closesOf(w));
	});
});

describe("a currency with no rate", () => {
	const usdRow = (w: World) =>
		spend(w, {
			amount: "10",
			currency: "USD",
			date: "2026-10-20T15:00:00Z",
			categoryName: "Dining",
		});

	it("closes as missing in the checkpoint, never blocking, and a later close started from that checkpoint keeps it", async () => {
		const { w } = await arsDiningBook();
		const row = await usdRow(w);
		await removeRates(ARS_RATES);
		try {
			// October closes with the row left out and listed.
			const device = await deviceClose(w, NOV_1);
			const missing = {
				currency: "ARS",
				rateType: "blue",
				date: "2026-10-20",
				rowId: row.id,
			};
			expect(device.firstCloses[0]?.checkpoint?.missingRates).toEqual([
				missing,
			]);
			// Dining: 30,000,000 - 10,000,000; the USD 10 is not valued at 1.
			expect(
				envelopeOf(
					device.firstCloses[0] as MonthCloseRecord,
					w.env.Dining as string,
				)?.left,
			).toBe(20_000_000);
			await closeAt(w, NOV_1);
			expectSameCloses(closesAfter(device), await closesOf(w));

			// December 1: the server closes November from October's checkpoint
			// (which carries the missing row); the device, from the book's start.
			const dec = new Date("2026-12-01T15:00:00Z");
			const closes = await recordsOf(w, NOV_1);
			const store = await deviceAt(w, dec);
			const next = await deviceClose(w, dec, { store, closes });
			expect(next.firstCloses.map((c) => c.month)).toEqual([202611]);
			expect(next.firstCloses[0]?.checkpoint?.missingRates).toEqual([missing]);
			await closeAt(w, dec);
			expectSameCloses(closesAfter(next, closes), await closesOf(w));
		} finally {
			await installRates(ARS_RATES);
		}
	});
});
