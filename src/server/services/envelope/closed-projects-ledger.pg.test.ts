/**
 * The fill-in of closed months moves no figure (B7), on the full test ledger:
 * an ARS book with two years of closes and a row of every kind, one project
 * counted in an envelope and one not in the budget. Its closes
 * are put back to what they were before they kept projects, every figure of
 * every month is read, the first read of the budget fills them in, and every
 * figure is read again.
 */
import { computeBook } from "@retrospend/domain/envelope/engine";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { userTransaction } from "~/server/db-tx";
import {
	CLOCK,
	fullAccount,
} from "~/server/services/protection/switch-test-support";
import { dropParityRates, seedParityRates } from "~/test/parity/rates";
import { adminDb } from "~/test/pg-harness";
import { loadBook } from "./inputs";
import { monthViewIn } from "./month-read";
import { planCostIn, yearViewIn } from "./plan-read";
import { getMonth } from "./read.service";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

/** Every figure of every month, read as the screens read it; writes nothing. */
function figures(userId: string) {
	return userTransaction(
		adminDb,
		userId,
		async (tx) => {
			const loaded = await loadBook(tx, userId, { now: CLOCK, needFrom: 0 });
			if (!loaded) throw new Error("no book");
			const state = computeBook(loaded.input);
			const months = state.months.map((m) => m.month);
			const views = [];
			// The current month from its checkpoint, each other one as asked for.
			views.push((await monthViewIn(tx, userId, CLOCK))?.dto);
			for (const month of months)
				views.push((await monthViewIn(tx, userId, CLOCK, month))?.dto);
			const year = await yearViewIn(
				tx,
				userId,
				Math.floor(loaded.input.currentMonth / 100),
				CLOCK,
			);
			return {
				prints: [...loaded.prints],
				activity: loaded.input.activity,
				months: state.months.map((m) => ({
					month: m.month,
					envelopes: [...m.envelopes],
					totals: m.totals,
					toAssign: state.toAssign(m.month),
				})),
				views,
				year,
				plan: await planCostIn(tx, userId, {}, CLOCK),
			};
		},
		{ timeout: 60_000 },
	);
}

const closesOf = (bookId: string) =>
	adminDb.monthClose.findMany({ where: { bookId }, orderBy: { month: "asc" } });
type Summary = { projects?: Record<string, string | null> };

describe("filling in the closes of the full test ledger", () => {
	let userId: string;
	let bookId: string;
	let rates: Awaited<ReturnType<typeof seedParityRates>>;

	beforeAll(async () => {
		rates = await seedParityRates(30);
		const { ledger } = await fullAccount(3);
		userId = ledger.userId;
		vi.useFakeTimers({ toFake: ["Date"], now: CLOCK });
		bookId = (
			await adminDb.budgetBook.findFirstOrThrow({
				where: { createdById: userId, isPersonal: true },
			})
		).id;
		// The seed closes months before it sets the projects: closed again with them.
		await adminDb.monthClose.deleteMany({ where: { bookId } });
		await getMonth(userId, undefined, CLOCK);
	});
	afterAll(async () => {
		vi.useRealTimers();
		await dropParityRates(rates);
	});

	it("changes no figure of any month, no revision and no checkpoint", async () => {
		const whole = await closesOf(bookId);
		await adminDb.$executeRaw`UPDATE month_close SET summary = summary - 'projects' WHERE "bookId" = ${bookId}`;
		const bare = await closesOf(bookId);
		for (const c of bare)
			expect((c.summary as Summary).projects).toBeUndefined();
		const before = await figures(userId);

		await getMonth(userId, undefined, CLOCK);

		const filled = await closesOf(bookId);
		expect(await figures(userId)).toEqual(before);
		expect(filled).toEqual(
			bare.map((c, i) => ({
				...c,
				summary: {
					...(c.summary as object),
					projects: (filled[i]?.summary as Summary | undefined)?.projects,
				},
			})),
		);
		// What the first closing wrote itself is what the fill-in says.
		expect(filled).toEqual(whole);

		// The ledger does say something here: closed months with shares in the envelope of their project.
		const kept = filled.flatMap((c) =>
			Object.values((c.summary as Summary).projects ?? {}),
		);
		expect(filled.length).toBeGreaterThan(12);
		expect(kept.some((envelope) => envelope !== null)).toBe(true);
		const last = filled.at(-1)?.month ?? 0;
		expect(
			before.activity.filter(
				(a) => a.source === "SHARE" && a.envelopeId && a.month <= last,
			).length,
		).toBeGreaterThan(1);
	});
});
