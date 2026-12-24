/**
 * What the parity ledger and its rest leave out and a phone must still answer
 * from. Money that changed hands: one payment over two projects (one of them
 * hidden) in one currency, one still proposed, one turned down. A person
 * without an account, on both sides of a debt. A foreign account that is part
 * of the budget, and the rate each account was last valued at.
 */
import { randomUUID } from "node:crypto";
import type { Prisma } from "~prisma";
import type { ParityLedger } from "../parity/ledger";
import { seedRate } from "../parity/rates";
import { D } from "../parity/seed-context";
import { adminDb, fixtureDb } from "../pg-harness";

type Part = Pick<
	Prisma.SettlementUncheckedCreateInput,
	"amount" | "projectId" | "isOffset"
>;

/** One side of a cost or a payment. */
interface Party {
	type: "user" | "shadow";
	id: string;
}
const user = (id: string): Party => ({ type: "user", id });

interface Paid {
	from: Party;
	to: Party;
	currency: string;
	on: string;
	status: "FINALIZED" | "PROPOSED" | "REJECTED";
	parts: Part[];
	note?: string;
	method?: string;
	recordedBy: string;
}

async function seedPayment(p: Paid): Promise<void> {
	const id = randomUUID();
	const at = new Date(`${p.on}T15:00:00Z`);
	const total = p.parts.reduce(
		(sum, part) => (part.isOffset ? sum : sum.plus(String(part.amount))),
		D(0),
	);
	const done = p.status === "FINALIZED";
	// The header and its rows are checked together when the transaction ends.
	await fixtureDb.$transaction(async (tx) => {
		await tx.payment.create({
			data: {
				id,
				payerType: p.from.type,
				payerId: p.from.id,
				payeeType: p.to.type,
				payeeId: p.to.id,
				amount: total,
				currency: p.currency,
				paidOn: new Date(`${p.on}T00:00:00Z`),
				paymentMethod: p.method,
				note: p.note,
				recordedByType: "user",
				recordedById: p.recordedBy,
				status: p.status,
			},
		});
		for (const part of p.parts)
			await tx.settlement.create({
				data: {
					...part,
					fromParticipantType: p.from.type,
					fromParticipantId: p.from.id,
					toParticipantType: p.to.type,
					toParticipantId: p.to.id,
					currency: p.currency,
					status: p.status,
					confirmedByPayer: true,
					confirmedByPayee: done,
					paymentGroupId: id,
					paymentMethod: p.method,
					note: p.note,
					initiatedAt: at,
					settledAt: done ? at : null,
					rejectedAt: p.status === "REJECTED" ? at : null,
				},
			});
	});
}

/** A book that came from the old budget, with a hidden expense of its first month to review. */
async function seedMigrated({ userId, bookId }: ParityLedger): Promise<void> {
	const id = randomUUID();
	const { startMonth, startDate } = await adminDb.budgetBook.update({
		where: { id: bookId },
		data: {
			legacyMigratedAt: new Date("2024-12-01T00:00:00Z"),
			legacyHiddenIds: [id],
		},
	});
	await fixtureDb.expense.create({
		data: {
			id,
			userId,
			title: "Old and hidden",
			amount: D("12"),
			currency: "USD",
			date: new Date(
				Math.max(
					startDate.getTime(),
					Date.UTC(Math.floor(startMonth / 100), (startMonth % 100) - 1, 28),
				),
			),
			amountInUSD: D("12"),
			exchangeRate: D(1),
			pricingSource: "manual",
			excludeFromAnalytics: true,
		},
	});
}

/** Rows the server writes and a phone only reads: a guest, a request to fix a cost, a bill's period, an import, a way to be paid. */
async function seedReadOnly(
	me: string,
	projectId: string,
	asked: { transactionId: string; by: Party },
): Promise<void> {
	await fixtureDb.guestSession.create({
		data: {
			name: "Gus",
			email: "gus@example.invalid",
			magicLinkId: randomUUID(),
			projectId,
			sessionToken: randomUUID(),
		},
	});
	await fixtureDb.fixRequest.create({
		data: {
			id: randomUUID(),
			transactionId: asked.transactionId,
			requestedByType: asked.by.type,
			requestedById: asked.by.id,
			askedType: "user",
			askedId: me,
			message: "It was 70",
		},
	});
	await fixtureDb.billingPeriod.create({
		data: {
			projectId,
			label: "September",
			startDate: new Date("2026-09-01T00:00:00Z"),
			endDate: new Date("2026-09-30T00:00:00Z"),
		},
	});
	await fixtureDb.importJob.create({
		data: {
			userId: me,
			status: "READY_FOR_REVIEW",
			type: "CSV",
			fileName: "bank.csv",
			fileSize: 10,
			fileType: "csv",
			totalTransactions: 3,
			readyForReviewAt: new Date("2026-10-14T15:00:00Z"),
		},
	});
	await fixtureDb.paymentMethod.create({
		data: { userId: me, type: "bank", label: "My bank", rank: 0 },
	});
}

/** Ana has no account: she owes 40 USD, is owed 30, and paid 15 back. Answers her id and what she paid. */
async function seedGuest(me: string) {
	const ana = await fixtureDb.shadowProfile.create({
		data: { createdById: me, name: "Ana", email: "ana@example.com" },
	});
	const guest: Party = { type: "shadow", id: ana.id };
	const cost = (title: string, on: string, paidBy: Party, share: string) =>
		fixtureDb.sharedTransaction.create({
			data: {
				description: title,
				amount: D(share).times(2),
				currency: "USD",
				date: new Date(`${on}T15:00:00Z`),
				paidByType: paidBy.type,
				paidById: paidBy.id,
				createdByType: "user",
				createdById: me,
				splitParticipants: {
					create: [user(me), guest].map(({ type, id }) => ({
						participantType: type,
						participantId: id,
						shareAmount: D(share),
						verificationStatus: "ACCEPTED" as const,
					})),
				},
			},
		});
	await cost("Museum with Ana", "2026-09-10", user(me), "40");
	const taxi = await cost("Taxi with Ana", "2026-10-08", guest, "30");
	await seedPayment({
		from: guest,
		to: user(me),
		currency: "USD",
		on: "2026-10-09",
		status: "FINALIZED",
		parts: [{ amount: D("15") }],
		recordedBy: me,
	});
	return { guestId: ana.id, asked: { transactionId: taxi.id, by: guest } };
}

/**
 * Update balance and the account form store the rate an account was valued at,
 * and the undo of an update puts it back; the seeded accounts have none. The
 * JPY one also becomes part of the budget, so the bank check values it.
 */
async function seedAccountRates(userId: string): Promise<void> {
	for (const a of await adminDb.assetAccount.findMany({ where: { userId } })) {
		const rate = seedRate(
			a.currency,
			a.exchangeRateType ?? "official",
			a.createdAt,
		);
		await adminDb.assetAccount.update({
			where: { id: a.id },
			data: {
				exchangeRate: rate,
				...(a.currency === "JPY" ? { inBudget: true } : {}),
			},
		});
	}
}

/** The daily history the rate charts draw. The table is everyone's: seeded once a run. */
export async function seedRateHistory(): Promise<void> {
	await adminDb.exchangeRateHistory.createMany({
		skipDuplicates: true,
		data: ["2026-07-01", "2026-09-01", "2026-10-01"].flatMap((day, i) => [
			{
				date: new Date(day),
				currency: "ARS",
				type: "blue",
				rate: 1300 + i * 50,
			},
			{ date: new Date(day), currency: "KWD", type: "official", rate: "0.31" },
		]),
	});
}

export async function seedMore(
	ledger: ParityLedger,
): Promise<{ guestId: string }> {
	await seedMigrated(ledger);
	await seedAccountRates(ledger.userId);
	const { userId: me, bobId: bob, hiddenProjectId } = ledger;
	// Found by name in the search case: a person with an account.
	await adminDb.user.update({ where: { id: bob }, data: { name: "Bob Quiroga" } });
	const shown = await adminDb.projectParticipant.findFirstOrThrow({
		where: { participantId: me, projectId: { not: hiddenProjectId } },
	});
	await seedPayment({
		from: user(me),
		to: user(bob),
		recordedBy: me,
		currency: "USD",
		on: "2026-09-20",
		status: "FINALIZED",
		note: "for lunch",
		method: "Bank transfer",
		parts: [
			{ amount: D("10.25"), projectId: hiddenProjectId },
			{ amount: D("4.75"), projectId: shown.projectId },
		],
	});
	await seedPayment({
		from: user(bob),
		to: user(me),
		recordedBy: bob,
		currency: "ARS",
		on: "2026-10-05",
		status: "PROPOSED",
		parts: [{ amount: D("15000") }],
	});
	await seedPayment({
		from: user(me),
		to: user(bob),
		recordedBy: me,
		currency: "ARS",
		on: "2026-10-06",
		status: "REJECTED",
		parts: [{ amount: D("99") }],
	});
	const { guestId, asked } = await seedGuest(me);
	await seedReadOnly(me, shown.projectId, asked);
	return { guestId };
}
