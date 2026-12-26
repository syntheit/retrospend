/**
 * The ten money sheets that send one key for each opening, through the real
 * route: a first save got no answer but is stored, then another amount is sent
 * under the same key. One row stands, and it is the first.
 *
 * ARS home, 1,412 ARS for one USD (Official, which Wise uses). A budget with
 * ARS 1,000,000 not planned; Rent has a target of 500, Dining of 200.
 * Wise holds USD 300; the Loan owes ARS 90,000.
 */
import { randomUUID } from "node:crypto";
import { addMonths } from "@retrospend/domain/envelope/calendar";
import { budgetMonthOf, isoDateIn } from "@retrospend/domain/envelope/months";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
	arsUser,
	balanceOf,
	openAccount,
	seedArsRates,
	TODAY_ZONE,
} from "~/server/services/accounts/test-fixtures";
import {
	addRow,
	setupInput,
} from "~/server/services/envelope/__tests__/pg-fixture";
import { setupEnvelopeBook } from "~/server/services/envelope/setup.mutation";
import { forUser } from "~/server/services/preview";
import { adminDb, fixtureDb } from "~/test/pg-harness";
import { type WebAnswer, webOf } from "./web-route";

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));
beforeAll(seedArsRates);

const REUSED = { status: 422, problem: "idempotency_key_reused" };
const RAN = { status: 409, problem: "idempotency_replay_unavailable" };
const ok = (answer: WebAnswer) => {
	expect(answer, JSON.stringify(answer)).toMatchObject({ status: 200 });
	return answer.data;
};

async function world() {
	const { user } = await arsUser();
	const userId = user.id;
	const cat = (name: string) =>
		fixtureDb.category
			.create({ data: { name, color: "blue", userId } })
			.then((c) => c.id);
	const [rent, dining] = [await cat("Rent"), await cat("Dining")];
	await forUser(userId).apply(setupEnvelopeBook, {
		...setupInput({ rent, dining }),
		startingMoneyMinor: 100_000_000,
		timeZone: TODAY_ZONE,
	});
	const book = await adminDb.budgetBook.findFirstOrThrow({
		where: { createdById: userId },
		include: { envelopes: true },
	});
	const idOf = (name: string) =>
		book.envelopes.find((e) => e.name === name)?.id as string;
	return {
		userId,
		bookId: book.id,
		startingRow: book.startingBalanceExpenseId,
		dining: idOf("Dining"),
		spending: idOf("Spending"),
		wise: await openAccount(userId, "Wise", "INVESTMENT", "USD", 300, {
			exchangeRateType: "official",
		}),
		loan: await openAccount(userId, "Loan", "LIABILITY_LOAN", "ARS", 90_000),
		web: await webOf(userId),
	};
}
type World = Awaited<ReturnType<typeof world>>;

/** Money that came from Wealth into the budget, in ARS. */
const fromWealth = async (w: World) =>
	(
		await adminDb.wealthTransfer.findMany({
			where: { bookId: w.bookId, direction: "FROM_WEALTH" },
			orderBy: { amount: "asc" },
		})
	).map((r) => r.amount.toString());
const counted = async (w: World) =>
	(
		await fixtureDb.assetAccount.findUniqueOrThrow({ where: { id: w.wise } })
	).countedUnits.toString();
const adjustments = async (w: World) =>
	(
		await fixtureDb.expense.findMany({
			where: { userId: w.userId, entryKind: "ADJUSTMENT" },
		})
	).map((r) => `${r.direction} ${r.amount}`);

/** 500 is stored and its answer lost; 5000 typed over it is refused, and asking names the 500. */
async function firstStands(
	w: World,
	path: string,
	body: (minor: number) => unknown,
) {
	const key = randomUUID();
	ok(await w.web.call(path, body(50_000), key));
	expect(await w.web.call(path, body(500_000), key)).toEqual(REUSED);
	expect(await w.web.ask({ key, path, input: body(50_000) })).toBe("unkept");
	expect(await w.web.ask({ key, path, input: body(500_000) })).toBe("reused");
}

describe("another amount under the key of a stored one", () => {
	it("a limit stays at 500", async () => {
		const w = await world();
		await adminDb.budgetBook.update({
			where: { id: w.bookId },
			data: { style: "LIMITS", fundingSource: "TARGETS" },
		});
		const id = randomUUID();
		await firstStands(w, "envelope.setLimit", (amountMinor) => ({
			id,
			envelopeId: w.dining,
			amountMinor,
			scope: "FROM_NOW_ON",
		}));
		const { targetAmount } = await adminDb.envelope.findUniqueOrThrow({
			where: { id: w.dining },
		});
		expect(targetAmount?.toString()).toBe("500");
	});

	it("a payment on a debt stays at 500", async () => {
		const w = await world();
		const id = randomUUID();
		await firstStands(w, "envelope.recordDebtPayment", (principalMinor) => ({
			id,
			liabilityId: w.loan,
			fromAccountId: null,
			envelopeId: null,
			principalMinor,
			interestMinor: 0,
		}));
		// 90,000 less 500.
		expect(await balanceOf(w.loan)).toBe("89500");
	});

	it("a reconcile keeps its first difference", async () => {
		const w = await world();
		const id = randomUUID();
		// The budget holds 1,000,000; the bank 500 less, then 5,000 less.
		await firstStands(w, "envelope.reconcile", (less) => ({
			id,
			bankMinor: 100_000_000 - less,
		}));
		expect(await adjustments(w)).toEqual(["OUT 500"]);
	});

	it("a plan stays at 500", async () => {
		const w = await world();
		const batchId = randomUUID();
		await firstStands(w, "envelope.usePlan", (amountMinor) => ({
			batchId,
			amountMinor,
			rest: "LEAVE",
		}));
		const rows = await adminDb.budgetMovement.findMany({ where: { batchId } });
		// The targets take 700, so all of the 500 has a place.
		expect(rows.reduce((sum, r) => sum + Number(r.amount), 0)).toBe(500);
	});

	it("an income rule keeps its first share", async () => {
		const w = await world();
		const id = randomUUID();
		await firstStands(w, "envelope.createRule", (minor) => ({
			id,
			name: "Rule",
			match: { kind: "ANY" },
			action: { kind: "PERCENT", basisPoints: minor / 100 },
			envelopeId: w.dining,
		}));
		// 500 hundredths of a percent, not 5,000.
		const rule = await adminDb.incomeRule.findUniqueOrThrow({ where: { id } });
		expect(rule.value?.toString()).toBe("5");
	});

	it("an overspend is taken once, and the same press says that it was", async () => {
		const w = await world();
		// The budget began two months ago; last month Spending went over by 500.
		const now = budgetMonthOf(isoDateIn(new Date(), TODAY_ZONE), [
			{ fromMonth: 0, startDay: 1 },
		]);
		const day = (month: number, d: number) =>
			new Date(Date.UTC(Math.floor(month / 100), (month % 100) - 1, d, 15));
		const start = addMonths(now, -2);
		await adminDb.budgetBook.update({
			where: { id: w.bookId },
			data: { startMonth: start, startDate: day(start, 1) },
		});
		await adminDb.bookPeriod.updateMany({
			where: { bookId: w.bookId },
			data: { fromMonth: start },
		});
		if (w.startingRow)
			await fixtureDb.expense.update({
				where: { id: w.startingRow },
				data: { date: day(start, 1) },
			});
		const over = await addRow(
			w.userId,
			{ amount: 500 },
			day(addMonths(now, -1), 15),
		);
		await fixtureDb.expense.update({
			where: { id: over.id },
			data: { currency: "ARS", amountInUSD: "0.35", exchangeRate: "1412" },
		});
		const path = "envelope.carryOverspend";
		const key = randomUUID();
		const input = {
			id: randomUUID(),
			envelopeId: w.spending,
			amountMinor: 50_000,
		};
		ok(await w.web.call(path, input, key));
		expect(await w.web.call(path, input, key)).toEqual(RAN);
		expect(await w.web.ask({ key, path, input })).toBe("unkept");
		const rows = await adminDb.budgetMovement.findMany({
			where: { bookId: w.bookId, kind: "CARRY_OVERSPEND" },
		});
		expect(rows.map((r) => r.amount.toString())).toEqual(["500"]);
	});
});

describe("Move from Wealth", () => {
	const moved = (w: World, id: string) => ({
		id,
		fromAccountId: w.wise,
		toAccountId: null,
		fromCurrency: "USD",
		toCurrency: "ARS",
		fromAmount: "100",
		// What arrived, as typed: 100 at 1,412.
		toAmount: "141200",
		putIn: null,
	});
	const count = (w: World, id: string, units: string) => ({
		id,
		accountId: w.wise,
		units,
		putIn: null,
	});
	const COUNT = "wealth.income.moveIn.save";

	it("USD 100 moved, then counted from the same sheet: one row of ARS 141,200, nothing counted", async () => {
		const w = await world();
		const key = randomUUID();
		const move = moved(w, randomUUID());
		ok(await w.web.call("entry.transfer.save", move, key));
		expect(await w.web.call(COUNT, count(w, randomUUID(), "100"), key)).toEqual(
			REUSED,
		);
		expect(await fromWealth(w)).toEqual(["141200"]);
		expect(await counted(w)).toBe("0");
		expect(await balanceOf(w.wise)).toBe("200");
		expect(
			await w.web.ask({ key, path: "entry.transfer.save", input: move }),
		).toBe("unkept");
		// Undo by the id that was sent.
		ok(
			await w.web.call("wealth.transfers.delete.save", {
				transferId: move.id,
			}),
		);
		expect(await fromWealth(w)).toEqual([]);
		expect(await balanceOf(w.wise)).toBe("300");
	});

	it("50 counted, 10 lost, 55 typed: Undo of the 10 leaves the 50", async () => {
		const w = await world();
		ok(await w.web.call(COUNT, count(w, randomUUID(), "50"), randomUUID()));
		const [id, key] = [randomUUID(), randomUUID()];
		ok(await w.web.call(COUNT, count(w, id, "10"), key));
		expect(await w.web.call(COUNT, count(w, id, "55"), key)).toEqual(REUSED);
		// 50 and 10 dollars at 1,412.
		expect(await counted(w)).toBe("60");
		expect(await fromWealth(w)).toEqual(["14120", "70600"]);
		ok(await w.web.call("wealth.income.undoMoveIn.save", count(w, id, "10")));
		expect(await counted(w)).toBe("50");
		expect(await fromWealth(w)).toEqual(["70600"]);
	});
});

it("Welcome back: set what I have, then start fresh from the same sheet, runs the first only", async () => {
	const w = await world();
	const key = randomUUID();
	const path = "envelope.welcomeBack";
	const have = {
		choice: "SET_HAVE_NOW",
		id: randomUUID(),
		amountMinor: 99_950_000,
	};
	ok(await w.web.call(path, have, key));
	const batchId = randomUUID();
	expect(
		await w.web.call(path, { choice: "START_FRESH", batchId }, key),
	).toEqual(REUSED);
	expect(await adjustments(w)).toEqual(["OUT 500"]);
	expect(await adminDb.budgetMovement.count({ where: { batchId } })).toBe(0);
	// Undo by the id that was sent.
	ok(await w.web.call("envelope.removeAdjustment", { expenseId: have.id }));
	expect(await adjustments(w)).toEqual([]);
});

/** Ana, who has no account, owes the person ARS 1,000. */
async function ana() {
	const { user } = await arsUser();
	const { id } = await adminDb.shadowProfile.create({
		data: { name: "Ana", createdById: user.id },
	});
	const owes = { participantType: "shadow", participantId: id } as const;
	const me = { participantType: "user", participantId: user.id } as const;
	const shared = await adminDb.sharedTransaction.create({
		data: {
			description: "Asado",
			amount: "1000",
			currency: "ARS",
			date: new Date("2026-10-08"),
			paidByType: "user",
			paidById: user.id,
			createdByType: "user",
			createdById: user.id,
			splitParticipants: {
				create: [
					{ ...owes, shareAmount: "1000", verificationStatus: "ACCEPTED" },
					{ ...me, shareAmount: "0", verificationStatus: "ACCEPTED" },
				],
			},
		},
	});
	return {
		userId: user.id,
		shared: shared.id,
		me,
		owes,
		web: await webOf(user.id),
		pay: (id: string, amount: string) => ({
			id,
			person: owes,
			direction: "incoming",
			currency: "ARS",
			amount,
		}),
		payments: async () =>
			(await adminDb.payment.findMany({ where: { payeeId: user.id } })).map(
				(p) => p.amount.toString(),
			),
	};
}
const RECORD = "settlement.paymentRecord";

describe("Settle up, Ana owes 1,000", () => {
	it("1000 twice: the second hears that it is stored, not that nothing is owed", async () => {
		const a = await ana();
		const [key, input] = [randomUUID(), a.pay(randomUUID(), "1000")];
		ok(await a.web.call(RECORD, input, key));
		expect(await a.web.call(RECORD, input, key)).toEqual(RAN);
		expect(await a.payments()).toEqual(["1000"]);
		expect(await a.web.ask({ key, path: RECORD, input })).toBe("unkept");
		ok(await a.web.call("people.undoPayment", { paymentId: input.id }));
		expect(await a.payments()).toEqual([]);
	});

	it("600 then 700: the 600 stands, and it is not called too much", async () => {
		const a = await ana();
		const [key, id] = [randomUUID(), randomUUID()];
		ok(await a.web.call(RECORD, a.pay(id, "600"), key));
		expect(await a.web.call(RECORD, a.pay(id, "700"), key)).toEqual(REUSED);
		expect(await a.payments()).toEqual(["600"]);
	});

	it("a payment that is refused leaves the key for the corrected one", async () => {
		const a = await ana();
		const [key, id] = [randomUUID(), randomUUID()];
		expect((await a.web.call(RECORD, a.pay(id, "1001"), key)).status).toBe(400);
		ok(await a.web.call(RECORD, a.pay(id, "1000"), key));
		expect(await a.payments()).toEqual(["1000"]);
	});
});

it("Correct a split: 1,000 corrected to 1,500, then 2,000 typed: the difference stays 500", async () => {
	const a = await ana();
	ok(await a.web.call(RECORD, a.pay(randomUUID(), "1000")));
	const id = randomUUID();
	const to = (amount: string) => ({
		id,
		transactionId: a.shared,
		description: "Correction to Asado",
		amount,
		paidBy: { type: "user", id: a.userId },
		categoryId: null,
		splitMode: "EXACT",
		splitWith: [
			{
				participant: { type: "shadow", id: a.owes.participantId },
				shareAmount: amount,
			},
			{ participant: { type: "user", id: a.userId }, shareAmount: "0" },
		],
	});
	const path = "corrections.correct.save";
	const key = randomUUID();
	ok(await a.web.call(path, to("1500"), key));
	expect(await a.web.call(path, to("2000"), key)).toEqual(REUSED);
	const rows = await adminDb.sharedTransaction.findMany({
		where: { correctsId: a.shared },
	});
	expect(rows.map((r) => r.amount.toString())).toEqual(["500"]);
});
