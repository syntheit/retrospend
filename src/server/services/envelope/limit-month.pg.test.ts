/**
 * A limit for one month on a real Limits book (SPEC §5.6). Real Postgres,
 * frozen clock, ARS book at blue (1,545 per USD), Buenos Aires, set up on
 * Nov 1. Amounts are pesos, by hand. Groceries has a standing 1,000; Dining
 * is a No target envelope, which only tracks until it gets a limit.
 */

import { randomUUID } from "node:crypto";
import { monthViewFrom } from "@retrospend/domain/envelope/month-read";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { SetLimitInput } from "~/lib/schemas/envelope-book";
import { userTransaction } from "~/server/db-tx";
import { forUser } from "~/server/services/preview";
import { engineStoreOf } from "~/test/engine-store";
import { adminDb } from "~/test/pg-harness";
import { monthSourceOf } from "../../../../packages/engine/src/budget-figures";
import { storeBookSource } from "../../../../packages/engine/src/budget-source";
import {
	ARS_RATES,
	arsWorld,
	assign,
	closeAt,
	installRates,
	removeRates,
	spend,
} from "./__tests__/close-world";
import { invariantAt } from "./__tests__/pg-fixture";
import { getAfford } from "./afford-read.service";
import {
	revertLimitMutation,
	revertStyleMutation,
	setLimitMutation,
	setStyleMutation,
} from "./book.mutation";
import { carryOverspendMutation } from "./close.mutation";
import { mergeEnvelopesMutation } from "./crud.mutation";
import { planFundingIn } from "./limit-target";
import { moveMoney, undoMovements } from "./movement.mutation";
import { getHistory, getMonth, getMonthSummary } from "./read.service";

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
		undoMovement: (movementId: string) =>
			db.apply(undoMovements, { id: randomUUID(), target: { movementId } }),
		funded: async (month: number) =>
			((
				await userTransaction(adminDb, w.userId, (tx) =>
					planFundingIn(tx, { bookId: w.bookId, month, currency: "ARS" }),
				)
			).get(id("Dining")) ?? 0) / 100,
		move: (
			from: string,
			to: string,
			pesos: number,
			kind: "MOVE" | "COVER" = "MOVE",
			month = NOV,
		) =>
			db.apply(moveMoney, {
				id: randomUUID(),
				month,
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
		/** What the envelope stores: its kind, its target in pesos and its leftover rule. */
		stored: async () => {
			const e = await adminDb.envelope.findUniqueOrThrow({
				where: { id: id("Dining") },
			});
			return {
				kind: e.kind,
				target: e.targetAmount === null ? null : Number(e.targetAmount),
				rule: e.leftoverRule,
			};
		},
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
				toAssign: (view?.toAssign.amount.minor ?? 0) / 100,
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
		expect(await w.stored()).toMatchObject({ kind: "MONTHLY" });
		await w.move("Groceries", "Dining", 50);
		await w.undo();
		expect(await w.read()).toMatchObject({ assigned: 150, has: false });
		expect(await w.stored()).toMatchObject({ kind: "NONE" });
	});

	it("leaves a pegged budget as it was", async () => {
		const w = await limitsBook();
		await w.peg(300);
		await w.limit(500);
		await w.undo();
		expect(await w.read()).toMatchObject({ assigned: 300, has: false });
		expect(await w.stored()).toMatchObject({ kind: "NONE" });
	});

	it("is refused once its month has closed", async () => {
		const w = await limitsBook();
		await w.limit(500);
		await w.closeAt("2026-12-02T15:00:00Z");
		await expect(w.undo()).rejects.toMatchObject({ code: "MONTH_CLOSED" });
		expect(await w.stored()).toMatchObject({ kind: "MONTHLY" });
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

/**
 * Two limits on Dining (500, then 800), 100 moved in from Groceries, the undo
 * of the last limit, the undo of the first limit's own movement, and the turn
 * to December, in the orders that matter. To assign starts at 1,000,000 less
 * Groceries' 1,000; a limit takes what it funds from it, a move takes nothing,
 * and December starts there again (November's leftovers return).
 */
describe("two limits and their undos in any order", () => {
	type Step = "500" | "800" | "move" | "undo" | "undo first" | "turn";
	type Refused = "ALREADY_UNDONE" | "MONTH_CLOSED" | "INVALID";
	type Case = {
		steps: ReadonlyArray<Step | [Step, Refused]>;
		want: { assigned: number; funded: number; toAssign: number };
		kind: "MONTHLY" | "NONE";
		target: number | null;
	};
	const none = { assigned: 0, funded: 0, toAssign: 999_000 };
	const at500 = { assigned: 500, funded: 500, toAssign: 998_500 };
	const moved100 = { assigned: 100, funded: 0, toAssign: 999_000 };
	/** As it was before the first limit, and with a limit whose target is gone or 500. */
	const before = { kind: "NONE", target: null } as const;
	const monthly = { kind: "MONTHLY", target: null } as const;
	const standing500 = { kind: "MONTHLY", target: 500 } as const;
	const month: Case[] = [
		{
			steps: ["500", "undo", ["undo first", "ALREADY_UNDONE"]],
			want: none,
			...before,
		},
		{
			steps: ["500", "undo first", "undo", ["undo", "INVALID"]],
			want: none,
			...before,
		},
		{ steps: ["500", "800", "undo first", "undo"], want: none, ...monthly },
		{ steps: ["500", "800", "undo", "undo first"], want: none, ...monthly },
		{
			steps: ["500", "800", "undo", ["undo", "INVALID"]],
			want: at500,
			...monthly,
		},
		{
			steps: ["500", "move", "800", "undo"],
			want: { assigned: 600, funded: 500, toAssign: 998_500 },
			...monthly,
		},
		{
			steps: ["500", "800", "move", "undo first", "undo"],
			want: moved100,
			...monthly,
		},
		{
			steps: ["move", "500", "undo", ["undo first", "ALREADY_UNDONE"]],
			want: moved100,
			...before,
		},
		{
			steps: [
				"500",
				"turn",
				["undo", "MONTH_CLOSED"],
				["undo first", "MONTH_CLOSED"],
			],
			want: none,
			...monthly,
		},
	];
	const always: Case[] = [
		{
			steps: ["500", "undo first", "undo", ["undo", "INVALID"]],
			want: none,
			...before,
		},
		{ steps: ["500", "turn", "undo"], want: none, ...before },
		{ steps: ["500", "800", "turn", "undo"], want: at500, ...standing500 },
		{ steps: ["500", "800", "undo", "turn"], want: at500, ...standing500 },
		{
			steps: ["500", "800", "undo first", "turn", "undo"],
			want: at500,
			...standing500,
		},
		{ steps: ["500", "turn", "move", "undo"], want: moved100, ...before },
		{
			steps: ["500", "800", "turn", ["undo first", "MONTH_CLOSED"], "undo"],
			want: at500,
			...standing500,
		},
	];
	const cases = [
		...month.map((c) => ({ ...c, scope: "THIS_MONTH" as const })),
		...always.map((c) => ({ ...c, scope: "FROM_NOW_ON" as const })),
	].map((c) => ({
		...c,
		name: `${c.scope}: ${c.steps
			.map((s) => (typeof s === "string" ? s : `${s[0]} refused`))
			.join(", ")}`,
	}));

	it.each(cases)("$name", async ({ steps, want, scope, kind, target }) => {
		const w = await limitsBook();
		let first = "";
		let now = NOV;
		const run = async (step: Step) => {
			if (step === "500" || step === "800") {
				const id = randomUUID();
				await w.limit(Number(step), { id, scope });
				first ||= id;
			} else if (step === "move")
				await w.move("Groceries", "Dining", 100, "MOVE", now);
			else if (step === "undo") await w.undo();
			else if (step === "undo first") await w.undoMovement(first);
			else {
				await w.closeAt("2026-12-02T15:00:00Z");
				now = 202612;
			}
		};
		for (const s of steps) {
			if (typeof s === "string") await run(s);
			else await expect(run(s[0])).rejects.toMatchObject({ code: s[1] });
		}
		const { assigned, toAssign, has } = await w.read();
		expect({ assigned, funded: await w.funded(now), toAssign }).toEqual(want);
		expect(has).toBe(want.funded > 0);
		expect(await w.stored()).toMatchObject({ kind, target });
		const sides = await invariantAt(w.userId, new Date());
		expect(sides.budget).toBe(sides.ledger);
	});

	it("a limit taken back is no longer offered for undo in the history", async () => {
		const w = await limitsBook();
		const id = randomUUID();
		await w.limit(500, { id });
		const offered = async () =>
			(await getHistory(w.userId, { limit: 50 }, new Date())).items.find(
				(i) => i.id === id,
			)?.canUndo;
		expect(await offered()).toBe(true);
		await w.undo();
		expect(await offered()).toBe(false);
	});
});

describe("the undo of a limit whose movement was undone, or that moved nothing", () => {
	it("a standing 500, 900 from now on, its 400 undone by the movement: the target goes back too, and December opens at 500", async () => {
		const w = await limitsBook({ Dining: m(500) });
		const id = randomUUID();
		await w.limit(900, { id, scope: "FROM_NOW_ON" });
		await w.undoMovement(id);
		expect(await w.read()).toMatchObject({ assigned: 500 });
		await w.undo();
		expect(await w.read()).toMatchObject({ assigned: 500 });
		expect(await w.stored()).toMatchObject({ kind: "MONTHLY", target: 500 });
		await w.closeAt("2026-12-02T15:00:00Z");
		expect(await w.read()).toMatchObject({ assigned: 500 });
	});

	it("500 moved in and 500 from now on moves nothing; its undo puts target, kind and leftover rule back", async () => {
		const w = await limitsBook();
		await adminDb.envelope.update({
			where: { id: w.id("Dining") },
			data: { leftoverRule: "CARRY" },
		});
		await w.move("Groceries", "Dining", 500);
		const set = await w.limit(500, { scope: "FROM_NOW_ON" });
		expect(set.value.movements).toEqual([]);
		expect(await w.stored()).toEqual({
			kind: "MONTHLY",
			target: 500,
			rule: "RETURN",
		});
		const undone = await w.undo();
		expect(undone.value.movements).toEqual([]);
		expect(await w.stored()).toEqual({
			kind: "NONE",
			target: null,
			rule: "CARRY",
		});
		expect(await w.read()).toMatchObject({ assigned: 500, has: false });
	});

	it("a leftover rule that swept into an envelope the book no longer has stays the style's", async () => {
		const w = await limitsBook();
		await w.limit(500);
		const env = await adminDb.envelope.findUniqueOrThrow({
			where: { id: w.id("Dining") },
		});
		await adminDb.envelope.update({
			where: { id: env.id },
			data: {
				limitUndo: {
					...(env.limitUndo as object),
					leftover: { rule: "SWEEP", sweepToId: "gone" },
				},
			},
		});
		await w.undo();
		expect(await w.stored()).toEqual({
			kind: "NONE",
			target: null,
			rule: "RETURN",
		});
	});

	it("is refused after a style switch, and December keeps its money", async () => {
		const w = await limitsBook({ Dining: m(500) });
		await w.limit(700, { scope: "FROM_NOW_ON" });
		const to = (style: "FLEX" | "LIMITS", have?: number) =>
			w.db.apply(setStyleMutation, {
				id: randomUUID(),
				style,
				leftovers: "STYLE_DEFAULT",
				...(have === undefined ? {} : { haveNowMinor: have }),
			});
		await to("FLEX", 0);
		await w.closeAt("2026-12-02T15:00:00Z");
		await to("LIMITS");
		const before = await w.read();
		await expect(w.undo()).rejects.toMatchObject({ code: "INVALID" });
		expect(await w.read()).toEqual(before);
		// The switch's own undo needs none of it.
		await w.db.apply(revertStyleMutation, {});
		expect(await w.read()).toMatchObject({ assigned: before.assigned });
	});
});

describe("a limit from now on, undone in December", () => {
	const DEC_2 = "2026-12-02T15:00:00Z";

	// December 2026 has the Mondays 7, 14, 21 and 28: 4 weeks (November has 5).
	it.each([
		[
			"100 a week: 4 weeks are 400",
			{ targetAmount: 100, targetCadence: "WEEK" },
			400,
		],
		[
			"USD 10 a month at blue: 15,450",
			{ targetAmount: 10, targetCurrency: "USD" },
			15_450,
		],
	] as const)("back to %s", async (_, target, want) => {
		const w = await limitsBook({ Dining: m(500) });
		await adminDb.envelope.update({
			where: { id: w.id("Dining") },
			data: target,
		});
		await w.limit(700, { scope: "FROM_NOW_ON" });
		await w.closeAt(DEC_2);
		expect(await w.read()).toMatchObject({ assigned: 700 });
		await w.undo();
		expect(await w.read()).toMatchObject({ assigned: want });
		expect(await w.funded(202612)).toBe(want);
	});

	it("a standing 500, 800 for November, then 900: December is 500", async () => {
		const w = await limitsBook({ Dining: m(500) });
		await w.limit(800);
		await w.limit(900, { scope: "FROM_NOW_ON" });
		await w.closeAt(DEC_2);
		expect(await w.read()).toMatchObject({ assigned: 900 });
		await w.undo();
		expect(await w.read()).toMatchObject({ assigned: 500, has: true });
	});

	it("a standing 500, 100 moved out, 500 again, then 700: December is 500", async () => {
		const w = await limitsBook({ Dining: m(500) });
		await w.move("Dining", "Groceries", 100);
		await w.limit(500);
		await w.limit(700, { scope: "FROM_NOW_ON" });
		await w.closeAt(DEC_2);
		await w.undo();
		expect(await w.read()).toMatchObject({ assigned: 500 });
		expect(await w.funded(202612)).toBe(500);
	});

	it("money moved in December stays on top of the 500", async () => {
		const w = await limitsBook({ Dining: m(500) });
		await w.limit(700, { scope: "FROM_NOW_ON" });
		await w.closeAt(DEC_2);
		await w.move("Groceries", "Dining", 50, "MOVE", 202612);
		await w.undo();
		expect(await w.read()).toMatchObject({ assigned: 550 });
		expect(await w.funded(202612)).toBe(500);
	});
});

describe("a month that did not run as Limits keeps its reading", () => {
	const DEC_2 = new Date("2026-12-02T15:00:00Z");
	const toStyle = (
		userId: string,
		style: "LIMITS" | "FLEX",
		haveNowMinor?: number,
	) =>
		forUser(userId).apply(setStyleMutation, {
			id: randomUUID(),
			style,
			leftovers: "STYLE_DEFAULT",
			...(haveNowMinor === undefined ? {} : { haveNowMinor }),
		});
	/** November's Dining, and what December may still take for it. */
	const november = async (userId: string, dining: string) => {
		const view = await getMonth(userId, NOV, new Date());
		const e = view?.groups
			.flatMap((g) => g.envelopes)
			.find((x) => x.id === dining);
		const summary = await getMonthSummary(userId, NOV, new Date());
		return {
			status: e?.status,
			over: (view?.verdict.over.minor ?? 0) / 100,
			carryable: summary?.carryable.map((c) => c.amount.minor / 100),
		};
	};

	it("Flex in November, 300 assigned and 400 spent; the switch to Limits in December leaves it over by 100", async () => {
		const w = await arsWorld({}, NOV_1);
		const dining = w.env.Dining as string;
		await assign(w, NOV, "Dining", "300");
		await spend(w, {
			amount: "400",
			currency: "ARS",
			date: NOV_10,
			categoryName: "Dining",
		});
		await closeAt(w, DEC_2);
		const want = { status: "OVERSPENT", over: 100, carryable: [100] };
		expect(await november(w.userId, dining)).toEqual(want);
		await toStyle(w.userId, "LIMITS");
		expect(await november(w.userId, dining)).toEqual(want);
		// The phone's own engine says the same.
		const store = await engineStoreOf(w.userId, { budget: true });
		const device = await monthViewFrom(
			monthSourceOf(
				store,
				undefined,
				storeBookSource(store, { userId: w.userId }),
			),
			DEC_2,
			NOV,
		);
		expect(device?.dto.verdict.overEnvelopes).toEqual([
			{ id: dining, over: { minor: m(100), currency: "ARS" } },
		]);
	});

	it("a Limits month before a detour through Flex still only tracks an envelope without a limit", async () => {
		const w = await limitsBook();
		await w.spend(80);
		await w.closeAt("2026-12-02T15:00:00Z");
		const want = { status: "NO_TARGET", over: 0, carryable: [] };
		expect(await november(w.userId, w.id("Dining"))).toEqual(want);
		await toStyle(w.userId, "FLEX", 0);
		await toStyle(w.userId, "LIMITS");
		expect(await november(w.userId, w.id("Dining"))).toEqual(want);
	});

	it("so does one in which only a pegged budget had money, from the move", async () => {
		const w = await arsWorld({ style: "LIMITS" }, NOV_1);
		const dining = w.env.Dining as string;
		await adminDb.envelope.update({
			where: { id: dining },
			data: { kind: "NONE" },
		});
		await adminDb.budgetMovement.create({
			data: {
				id: randomUUID(),
				bookId: w.bookId,
				month: NOV,
				toEnvelopeId: dining,
				amount: 300,
				kind: "MIGRATION",
				actorUserId: w.userId,
			},
		});
		await spend(w, {
			amount: "350",
			currency: "ARS",
			date: NOV_10,
			categoryName: "Dining",
		});
		await closeAt(w, DEC_2);
		await toStyle(w.userId, "FLEX", 0);
		await toStyle(w.userId, "LIMITS");
		expect(await november(w.userId, dining)).toEqual({
			status: "NO_TARGET",
			over: 0,
			carryable: [],
		});
	});
});
