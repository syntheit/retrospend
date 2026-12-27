/**
 * A limit for one month on a real Limits book (SPEC §5.6). Real Postgres,
 * frozen clock, ARS book at blue (1,545 per USD), Buenos Aires, set up on
 * Nov 1. Amounts are pesos, by hand. Groceries has a standing 1,000; Dining
 * is a No target envelope, which only tracks until it gets a limit.
 */

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { SetLimitInput } from "~/lib/schemas/envelope-book";
import { forUser } from "~/server/services/preview";
import { adminDb } from "~/test/pg-harness";
import {
	ARS_RATES,
	arsWorld,
	assign,
	closeAt,
	installRates,
	removeRates,
	spend,
} from "./__tests__/close-world";
import { getAfford } from "./afford-read.service";
import {
	revertLimitMutation,
	setLimitMutation,
	setStyleMutation,
} from "./book.mutation";
import { carryOverspendMutation } from "./close.mutation";
import { mergeEnvelopesMutation } from "./crud.mutation";
import { moveMoney } from "./movement.mutation";
import { getMonth, getMonthSummary } from "./read.service";

const NOV_1 = new Date("2026-11-01T15:00:00Z");
const NOV_10 = "2026-11-10T15:00:00Z";
const NOV = 202611;
const m = (pesos: number) => pesos * 100;

beforeAll(async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(NOV_1);
	await installRates(ARS_RATES);
});

afterAll(async () => {
	vi.useRealTimers();
	await removeRates(ARS_RATES);
});

/** The signed pesos a limit edit moved into the envelope, and the limit before it. */
const moved = (r: Awaited<ReturnType<Book["limit"]>>) => ({
	by: r.value.movements.reduce(
		(t, x) =>
			t + (x.to === r.value.envelopeId ? 1 : -1) * (x.amount.minor / 100),
		0,
	),
	previous: r.value.previous.minor / 100,
});
type Book = Awaited<ReturnType<typeof limitsBook>>;

async function limitsBook(targets: Record<string, number> = {}) {
	const w = await arsWorld(
		{ style: "LIMITS", targets: { Groceries: m(1_000), ...targets } },
		NOV_1,
	);
	const id = (name: string) => w.env[name] as string;
	if (!targets.Dining)
		await adminDb.envelope.update({
			where: { id: id("Dining") },
			data: { kind: "NONE" },
		});
	const db = forUser(w.userId);
	return {
		userId: w.userId,
		bookId: w.bookId,
		id,
		db,
		limit: (pesos: number, extra: Partial<SetLimitInput> = {}) =>
			db.apply(setLimitMutation, {
				id: randomUUID(),
				envelopeId: id("Dining"),
				amountMinor: m(pesos),
				scope: "THIS_MONTH",
				...extra,
			}),
		undo: () =>
			db.apply(revertLimitMutation, {
				id: randomUUID(),
				envelopeId: id("Dining"),
			}),
		move: (
			from: string,
			to: string,
			pesos: number,
			kind: "MOVE" | "COVER" = "MOVE",
		) =>
			db.apply(moveMoney, {
				id: randomUUID(),
				month: NOV,
				from: id(from),
				to: id(to),
				amountMinor: m(pesos),
				kind,
			}),
		/** What the move from the old app gave a pegged budget. */
		peg: (pesos: number) =>
			adminDb.budgetMovement.create({
				data: {
					id: randomUUID(),
					bookId: w.bookId,
					month: NOV,
					toEnvelopeId: id("Dining"),
					amount: pesos,
					kind: "MIGRATION",
					actorUserId: w.userId,
				},
			}),
		kind: async () =>
			(
				await adminDb.envelope.findUniqueOrThrow({
					where: { id: id("Dining") },
				})
			).kind,
		closeAt: (at: string) => closeAt(w, new Date(at)),
		spend: (pesos: number, date = NOV_10) =>
			spend(w, {
				amount: String(pesos),
				currency: "ARS",
				date,
				categoryName: "Dining",
			}),
		async read(name = "Dining", month?: number) {
			const view = await getMonth(w.userId, month, new Date());
			const e = view?.groups
				.flatMap((g) => g.envelopes)
				.find((x) => x.id === id(name));
			return {
				hero: (view?.verdict.lead.amount.minor ?? 0) / 100,
				has: e?.hasLimit,
				assigned: (e?.assigned.minor ?? 0) / 100,
				left: (e?.left.minor ?? 0) / 100,
				over: e?.status === "OVERSPENT",
			};
		},
	};
}

describe("a limit for this month only is a limit", () => {
	it("counts, can be gone over, and is what a purchase is asked against", async () => {
		const w = await limitsBook();
		const ask = () =>
			getAfford(w.userId, {
				envelopeId: w.id("Dining"),
				amountMinor: m(300),
			});
		expect(await w.read()).toMatchObject({ hero: 1_000, has: false });
		expect(await ask()).toMatchObject({ state: "NO_LIMIT" });

		await w.limit(500);
		await w.spend(100);
		expect(await w.read()).toMatchObject({ hero: 1_400, has: true, left: 400 });
		expect(await ask()).toMatchObject({
			state: "FITS",
			after: { minor: m(100), currency: "ARS" },
		});

		await w.spend(550);
		expect(await w.read()).toMatchObject({ hero: 850, left: -150, over: true });
	});
});

describe("a limit is set to what was typed", () => {
	it("no target, 100 moved in, 500: adds 400", async () => {
		const w = await limitsBook();
		await w.move("Groceries", "Dining", 100);
		expect(moved(await w.limit(500))).toEqual({ by: 400, previous: 100 });
		expect(await w.read()).toMatchObject({ assigned: 500, has: true });
	});

	it("a standing 500 with 100 moved out, 500 again: adds 100", async () => {
		const w = await limitsBook({ Dining: m(500) });
		await w.move("Dining", "Groceries", 100);
		expect(moved(await w.limit(500))).toEqual({ by: 100, previous: 400 });
		expect(await w.read()).toMatchObject({ assigned: 500 });
	});

	it("500 this month, 650 spent and covered, 800: adds 150", async () => {
		const w = await limitsBook();
		await w.limit(500);
		await w.spend(650);
		await w.move("Groceries", "Dining", 150, "COVER");
		expect(moved(await w.limit(800))).toEqual({ by: 150, previous: 650 });
		expect(await w.read()).toMatchObject({ assigned: 800, left: 150 });
	});

	it("a standing 1,000 with 100 moved in, 1,200 from now on: adds 100, and December starts at 1,200", async () => {
		const w = await limitsBook({ Dining: m(1_000) });
		await w.move("Groceries", "Dining", 100);
		expect(moved(await w.limit(1_200, { scope: "FROM_NOW_ON" }))).toEqual({
			by: 100,
			previous: 1_100,
		});
		expect(await w.read()).toMatchObject({ assigned: 1_200 });
		await w.closeAt("2026-12-02T15:00:00Z");
		expect(await w.read()).toMatchObject({ assigned: 1_200, left: 1_200 });
	});

	it("no target, 400 moved in, 300: takes 100, and it is a limit", async () => {
		const w = await limitsBook();
		await w.move("Groceries", "Dining", 400);
		expect(moved(await w.limit(300))).toEqual({ by: -100, previous: 400 });
		expect(await w.read()).toMatchObject({ assigned: 300, has: true });
	});

	it("USD 10 at blue is 15,450: adds 15,000 to the 450 moved in", async () => {
		const w = await limitsBook();
		await w.move("Groceries", "Dining", 450);
		expect(moved(await w.limit(10, { currency: "USD" }))).toEqual({
			by: 15_000,
			previous: 450,
		});
		expect(await w.read()).toMatchObject({ assigned: 15_450 });
	});

	it("a book that just left Flex with 300,000 assigned and 115,450 spent, 10,000: over by 105,450", async () => {
		const w = await arsWorld({}, NOV_1);
		await assign(w, NOV, "Dining", "300000");
		await spend(w, {
			amount: "115450",
			currency: "ARS",
			date: NOV_10,
			categoryName: "Dining",
		});
		const db = forUser(w.userId);
		await db.apply(setStyleMutation, {
			id: randomUUID(),
			style: "LIMITS",
			leftovers: "STYLE_DEFAULT",
		});
		const dining = w.env.Dining as string;
		const r = await db.apply(setLimitMutation, {
			id: randomUUID(),
			envelopeId: dining,
			amountMinor: m(10_000),
			scope: "THIS_MONTH",
		});
		expect(moved(r)).toEqual({ by: -290_000, previous: 300_000 });
		expect(r.value.envelopes).toEqual([
			{
				id: dining,
				before: { minor: m(184_550), currency: "ARS" },
				after: { minor: m(-105_450), currency: "ARS" },
			},
		]);
	});

	it("a retry writes nothing and says the same limit before", async () => {
		const w = await limitsBook();
		await w.move("Groceries", "Dining", 100);
		const id = randomUUID();
		await w.limit(500, { id });
		const again = await w.limit(500, { id });
		expect(moved(again)).toEqual({ by: 400, previous: 100 });
		expect(await w.read()).toMatchObject({ assigned: 500 });
	});
});

describe("without a target, the month's funding says whether there is a limit", () => {
	it("the amount it holds from elsewhere is refused, at once and later", async () => {
		const w = await limitsBook();
		await w.peg(300);
		await expect(w.limit(300)).rejects.toThrow("from now on");
		await w.limit(500);
		await expect(w.limit(300)).rejects.toThrow("from now on");
		expect(await w.read()).toMatchObject({ assigned: 500, has: true });
		// Its way out.
		await w.limit(300, { scope: "FROM_NOW_ON" });
		expect(await w.read()).toMatchObject({ assigned: 300, has: true });
	});

	it("0 takes the limit away and leaves what came from elsewhere", async () => {
		const pegged = await limitsBook();
		await pegged.peg(300);
		await pegged.limit(500);
		await pegged.limit(0);
		expect(await pegged.read()).toMatchObject({ assigned: 300, has: false });
		await expect(pegged.limit(0)).rejects.toThrow("the limit already");

		const given = await limitsBook();
		await given.move("Groceries", "Dining", 100);
		await given.limit(500);
		await given.limit(0);
		expect(await given.read()).toMatchObject({ assigned: 100, has: false });
	});

	it("0 on a standing limit allows nothing this month", async () => {
		const w = await limitsBook({ Dining: m(500) });
		await w.spend(20);
		await w.limit(0);
		expect(await w.read()).toMatchObject({ has: true, left: -20, over: true });
	});

	it("money merged in from an envelope with a limit is no limit", async () => {
		const w = await limitsBook();
		await w.limit(500);
		await w.db.apply(mergeEnvelopesMutation, {
			id: randomUUID(),
			intoId: w.id("Everything else"),
			fromIds: [w.id("Dining")],
		});
		expect(await w.read("Everything else")).toMatchObject({
			assigned: 500,
			has: false,
		});
	});
});

describe("the undo of a limit for this month", () => {
	it("takes back the edit alone: money moved before and after it stays, and the envelope is No target again", async () => {
		const w = await limitsBook();
		await w.move("Groceries", "Dining", 100);
		await w.limit(500);
		expect(await w.kind()).toBe("MONTHLY");
		await w.move("Groceries", "Dining", 50);
		await w.undo();
		expect(await w.read()).toMatchObject({ assigned: 150, has: false });
		expect(await w.kind()).toBe("NONE");
	});

	it("leaves a pegged budget as it was", async () => {
		const w = await limitsBook();
		await w.peg(300);
		await w.limit(500);
		await w.undo();
		expect(await w.read()).toMatchObject({ assigned: 300, has: false });
		expect(await w.kind()).toBe("NONE");
	});

	it("is refused once its month has closed", async () => {
		const w = await limitsBook();
		await w.limit(500);
		await w.closeAt("2026-12-02T15:00:00Z");
		await expect(w.undo()).rejects.toMatchObject({ code: "MONTH_CLOSED" });
		expect(await w.kind()).toBe("MONTHLY");
	});
});

describe("over three months", () => {
	it("the leftover of a one month limit does not come back: 500 in January is 500", async () => {
		const w = await limitsBook();
		// As an envelope made in an income style stores it.
		await adminDb.envelope.update({
			where: { id: w.id("Dining") },
			data: { leftoverRule: "CARRY" },
		});
		await w.limit(500);
		await w.spend(100);
		expect(await w.read()).toMatchObject({ left: 400 });

		await w.closeAt("2026-12-02T15:00:00Z");
		await w.spend(50, "2026-12-02T15:00:00Z");
		expect(await w.read()).toMatchObject({
			hero: 1_000,
			has: false,
			left: -50,
			over: false,
		});

		await w.closeAt("2027-01-02T15:00:00Z");
		await w.limit(500);
		expect(await w.read()).toMatchObject({ has: true, left: 500 });
	});

	it("each closed month keeps its own limit", async () => {
		const w = await limitsBook();
		await w.limit(500);
		await w.closeAt("2026-12-02T15:00:00Z");
		await w.limit(800);
		await w.closeAt("2027-01-02T15:00:00Z");
		expect(await w.read("Dining", NOV)).toMatchObject({
			has: true,
			assigned: 500,
		});
		expect(await w.read("Dining", 202612)).toMatchObject({
			has: true,
			assigned: 800,
		});
		expect(await w.read()).toMatchObject({ has: false, assigned: 0 });
	});
});

describe("what a closed month went over", () => {
	/** November spent `spent` in Dining and closed; what December may still take for it. */
	async function december(spent: number, limit?: number) {
		const w = await limitsBook();
		if (limit) await w.limit(limit);
		await w.spend(spent);
		await w.closeAt("2026-12-02T15:00:00Z");
		const summary = await getMonthSummary(w.userId, NOV, new Date());
		const take = (pesos: number) =>
			w.db.apply(carryOverspendMutation, {
				id: randomUUID(),
				envelopeId: w.id("Dining"),
				amountMinor: m(pesos),
			});
		return { w, carryable: summary?.carryable, take };
	}

	it("is nothing for an envelope without a limit: 80 spent, none to take from December", async () => {
		const d = await december(80);
		expect(d.carryable).toEqual([]);
		await expect(d.take(80)).rejects.toMatchObject({ code: "OVER_CAP" });
	});

	it("is what a limit for that month was gone over by: 650 of 500 is 150", async () => {
		const d = await december(650, 500);
		expect(d.carryable).toEqual([
			{ id: d.w.id("Dining"), amount: { minor: m(150), currency: "ARS" } },
		]);
		await expect(d.take(151)).rejects.toMatchObject({ code: "OVER_CAP" });
		await d.take(150);
		const again = await getMonthSummary(d.w.userId, NOV, new Date());
		expect(again?.carryable).toEqual([]);
	});
});
