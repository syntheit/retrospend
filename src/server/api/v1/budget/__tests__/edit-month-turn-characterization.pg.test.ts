/**
 * M7 tranche 2 PR0 and PR0b: what a kind or leftover-rule change does to how
 * LAST month closes. PR0 pinned the hole, PR0b closed it: the three tests that
 * pinned it now say what is true (last month closes under the rule it had).
 *
 * SPEC.md:84 and :289-290 say a rule change applies from the next close, and
 * B7 says a closed month keeps the rules it closed with. The engine closes a
 * month that has no month_close row by TODAY's rules (ruleAtClose keys on the
 * envelope's kind and leftoverRule, packages/domain/src/envelope/engine.ts:125-129), and the month closes
 * lazily on the first read after the turn. So a write between the turn and
 * that first read decided how last month closed, unless the write itself
 * closed finished months first (begin, crud-shared.ts:33-36). updateEnvelope
 * always did; setTarget (begin), setStyle and revertStyle (ensureMonthsClosed)
 * now do too, so a rule change applies from the next close (B7).
 *
 * World (ARS, month from the 5th, Buenos Aires): the book starts Oct 10
 * (month 202610, Oct 5 to Nov 4) with 1,000,000.00 (100_000_000); Dining is
 * assigned 100,000.00 (10_000_000) in October and spends nothing. The clock
 * then turns to Nov 14 (month 202611) and nothing reads before the write.
 * By hand, October's 10_000_000 left in Dining:
 *   - closes by CARRY: Dining enters November with 10_000_000 and To assign
 *     (Not planned yet) is 100_000_000 - 10_000_000 = 90_000_000;
 *   - closes by RETURN: Dining enters November with 0 and the 10_000_000 goes
 *     back to To assign: 100_000_000 - 10_000_000 + 10_000_000 = 100_000_000.
 * An envelope that is not Monthly closes by CARRY whatever its stored rule
 * (ruleAtClose), which is why clearing a RETURN envelope's target changes
 * its close.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
	revertStyleMutation,
	setStyleMutation,
} from "~/server/services/envelope/book.mutation";
import { assignEnvelopes } from "~/server/services/envelope/movement.mutation";
import { forUser } from "~/server/services/preview";
import { adminDb } from "~/test/pg-harness";
import {
	type EditWire,
	envelopeRow,
	monthView,
	ok,
	trpcEditWire,
	v1EditWire,
} from "./edit-characterization-fixture";
import { mobileFrom, uuid } from "./fixtures";
import {
	arsWorld,
	assignBody,
	figures,
	installRates,
	LAST,
	NOW,
	type World,
} from "./movement-characterization-fixture";

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));

beforeAll(async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	await installRates();
});
afterAll(() => {
	vi.useRealTimers();
});

const OCT = new Date("2026-10-10T15:00:00Z");
const OCT_LATER = new Date("2026-10-12T15:00:00Z");

/** The book as the header says, with Dining holding 10_000_000 in October, the clock then at NOW and nothing read. */
async function octoberBook(
	o: { limits?: boolean; diningRule?: "RETURN" } = {},
) {
	const w = await arsWorld({
		spend: false,
		setupAt: OCT,
		clockAfter: OCT_LATER,
	});
	await forUser(w.userId).apply(
		assignEnvelopes,
		assignBody(w, [["Dining", 10_000_000]], { month: LAST }),
	);
	if (o.diningRule)
		await adminDb.envelope.update({
			where: { id: w.ids.Dining as string },
			data: { leftoverRule: o.diningRule },
		});
	if (o.limits)
		await forUser(w.userId).apply(setStyleMutation, {
			id: uuid(),
			style: "LIMITS",
			leftovers: "STYLE_DEFAULT",
		});
	vi.setSystemTime(NOW);
	return w;
}

const closes = (w: World) =>
	adminDb.monthClose.count({ where: { bookId: w.bookId } });

/** November's figures after the first read closes October. */
async function november(w: World) {
	await monthView(w);
	const f = await figures(w, "Dining");
	return { notPlannedYet: f.notPlannedYet, diningLeft: f.left };
}

const CLOSED_BY_CARRY = { notPlannedYet: 90_000_000, diningLeft: 10_000_000 };
const CLOSED_BY_RETURN = { notPlannedYet: 100_000_000, diningLeft: 0 };

const ear = (n: number) => `203.0.113.${200 + n}`;

describe.each(["v1", "trpc"] as const)(
	"setTarget across the month turn, over %s",
	(kind) => {
		let n = 0;
		const wireFor = (w: World): EditWire =>
			kind === "v1" ? v1EditWire(w, mobileFrom(ear(n++))) : trpcEditWire(w);
		const clearDining = (w: World) => ({
			id: uuid(),
			envelopeId: w.ids.Dining as string,
			kind: "NONE" as const,
			target: null,
		});

		it("control: a read after the turn closes October by RETURN, and a later kind change does not rewrite it", async () => {
			const w = await octoberBook({ diningRule: "RETURN" });
			expect(await closes(w)).toBe(0);
			expect(await november(w)).toEqual(CLOSED_BY_RETURN);
			expect(await closes(w)).toBe(1);
			ok(await wireFor(w).setTarget(clearDining(w)));
			expect(await envelopeRow(w, "Dining")).toMatchObject({ kind: "NONE" });
			expect(await november(w)).toEqual(CLOSED_BY_RETURN);
		});

		it("B7: a kind change after the turn and before any read leaves October closing by the old rule (RETURN)", async () => {
			const w = await octoberBook({ diningRule: "RETURN" });
			expect(await closes(w)).toBe(0);
			ok(await wireFor(w).setTarget(clearDining(w)));
			expect(await envelopeRow(w, "Dining")).toMatchObject({ kind: "NONE" });
			// setTarget closed October first, while Dining was still Monthly on RETURN.
			expect(await closes(w)).toBe(1);
			expect(await november(w)).toEqual(CLOSED_BY_RETURN);
			expect(await closes(w)).toBe(1);
		});

		it("updateEnvelope closes finished months before it writes (a rename makes the server close October)", async () => {
			const w = await octoberBook({ diningRule: "RETURN" });
			expect(await closes(w)).toBe(0);
			ok(
				await wireFor(w).updateEnvelope({
					id: uuid(),
					envelopeId: w.ids.Dining as string,
					name: "Eating out",
				}),
			);
			expect(await closes(w)).toBe(1);
			expect(await november(w)).toEqual(CLOSED_BY_RETURN);
		});
	},
);

describe("setStyle and revertStyle across the month turn", () => {
	it("control: a read after the turn closes October by CARRY, and a later switch to Limits does not rewrite it", async () => {
		const w = await octoberBook();
		expect(await november(w)).toEqual(CLOSED_BY_CARRY);
		await forUser(w.userId).apply(setStyleMutation, {
			id: uuid(),
			style: "LIMITS",
			leftovers: "STYLE_DEFAULT",
		});
		expect(await envelopeRow(w, "Dining")).toMatchObject({
			leftoverRule: "RETURN",
		});
		expect((await november(w)).diningLeft).toBe(10_000_000);
	});

	it("B7: a switch to Limits after the turn and before any read leaves October closing by the old rule (CARRY)", async () => {
		const w = await octoberBook();
		expect(await closes(w)).toBe(0);
		await forUser(w.userId).apply(setStyleMutation, {
			id: uuid(),
			style: "LIMITS",
			leftovers: "STYLE_DEFAULT",
		});
		expect(await envelopeRow(w, "Dining")).toMatchObject({
			leftoverRule: "RETURN",
		});
		// The switch closed October first, under CARRY: Dining enters November with its 10_000_000.
		expect(await closes(w)).toBe(1);
		expect(await november(w)).toEqual(CLOSED_BY_CARRY);
		expect(await closes(w)).toBe(1);
	});

	it("B7: undoing a switch to Limits after the turn and before any read leaves October closing by the old rule (RETURN)", async () => {
		// The switch happened in October (rules went to RETURN, funding from November); nothing read since the turn.
		const w = await octoberBook({ limits: true });
		expect(await envelopeRow(w, "Dining")).toMatchObject({
			leftoverRule: "RETURN",
		});
		expect(await closes(w)).toBe(0);
		await forUser(w.userId).apply(revertStyleMutation, {});
		expect(await envelopeRow(w, "Dining")).toMatchObject({
			leftoverRule: "CARRY",
		});
		// The undo closed October first, under the RETURN Limits had given it: the 10_000_000 goes back and Dining
		// enters November with no carry. November opened under Limits (funding from then), so its plan is funded
		// before the undo applies: Dining's 20_000 and Rent's 50_000 come out of To assign, which the undo leaves
		// alone (it applies from the next close): 100_000_000 - 10_000_000 + 10_000_000 - 70_000 = 99_930_000.
		expect(await closes(w)).toBe(1);
		expect(await november(w)).toEqual({
			notPlannedYet: 99_930_000,
			diningLeft: 20_000,
		});
		expect(await closes(w)).toBe(1);
	});
});
