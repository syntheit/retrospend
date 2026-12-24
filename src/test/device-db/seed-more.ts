/**
 * What the parity ledger and its rest leave out and a phone must still answer
 * from: money that changed hands. One payment over two projects (one of them
 * hidden) in one currency, one still proposed, one turned down, and an offset.
 */
import { randomUUID } from "node:crypto";
import type { Prisma } from "~prisma";
import type { ParityLedger } from "../parity/ledger";
import { D } from "../parity/seed-context";
import { adminDb, fixtureDb } from "../pg-harness";

type Part = Pick<
	Prisma.SettlementUncheckedCreateInput,
	"amount" | "projectId" | "isOffset"
>;

interface Paid {
	from: string;
	to: string;
	currency: string;
	on: string;
	status: "FINALIZED" | "PROPOSED" | "REJECTED";
	parts: Part[];
	note?: string;
	method?: string;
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
				payerType: "user",
				payerId: p.from,
				payeeType: "user",
				payeeId: p.to,
				amount: total,
				currency: p.currency,
				paidOn: new Date(`${p.on}T00:00:00Z`),
				paymentMethod: p.method,
				note: p.note,
				recordedByType: "user",
				recordedById: p.from,
				status: p.status,
			},
		});
		for (const part of p.parts)
			await tx.settlement.create({
				data: {
					...part,
					fromParticipantType: "user",
					fromParticipantId: p.from,
					toParticipantType: "user",
					toParticipantId: p.to,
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

export async function seedMore(ledger: ParityLedger): Promise<void> {
	await seedMigrated(ledger);
	const { userId: me, bobId: bob, hiddenProjectId } = ledger;
	const shown = await adminDb.projectParticipant.findFirstOrThrow({
		where: { participantId: me, projectId: { not: hiddenProjectId } },
	});
	await seedPayment({
		from: me,
		to: bob,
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
		from: bob,
		to: me,
		currency: "ARS",
		on: "2026-10-05",
		status: "PROPOSED",
		parts: [{ amount: D("15000") }],
	});
	await seedPayment({
		from: me,
		to: bob,
		currency: "ARS",
		on: "2026-10-06",
		status: "REJECTED",
		parts: [{ amount: D("99") }],
	});
}
