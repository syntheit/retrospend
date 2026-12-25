/**
 * The personal rows the parity ledger leaves out, on top of one: with them an
 * account has a row in every table protection seals, every foreign key between
 * those tables is used, and shared rows point at its categories and envelopes.
 * The protection tests check that claim against the inventory, so a table
 * added there without a row here fails them. Values are odd on purpose
 * (trailing zeros, text past ASCII, versions and stamps a restore must keep).
 */
import { randomUUID } from "node:crypto";
import { adminDb, fixtureDb } from "../pg-harness";
import type { ParityLedger } from "./ledger";
import { D } from "./seed-context";

const at = (iso: string) => new Date(iso);

async function seedPersonalRest(ledger: ParityLedger): Promise<void> {
	const { userId, accountIds, categoryIds } = ledger;
	const [account = "", other = ""] = accountIds;
	const [category = "", second = ""] = categoryIds;
	await adminDb.budget.create({
		data: {
			userId,
			categoryId: category,
			amount: D("1500.50"),
			currency: "ARS",
			period: at("2025-03-01T00:00:00Z"),
			pegToActual: true,
		},
	});
	await adminDb.assetHistory.create({
		data: { assetId: account, userId, balance: D("12.34500000") },
	});
	await adminDb.analyticsCategoryPreference.create({
		data: { userId, categoryId: second, isFlexible: true },
	});
	await adminDb.userPageSetting.createMany({
		data: [
			{ userId, page: "WEALTH", settings: { order: accountIds, zoom: 1.5 } },
			// The one page setting that stays (inventory plainRows).
			{ userId, page: "PROFILE", settings: { kind: "color" } },
		],
	});
	const rateOf = (where: object) =>
		adminDb.exchangeRate.findFirstOrThrow({ where, select: { id: true } });
	await adminDb.exchangeRateFavorite.createMany({
		data: [
			{
				userId,
				exchangeRateId: (await rateOf({ currency: { not: "USD" } })).id,
				order: 3,
			},
			{
				userId,
				exchangeRateId: (await rateOf({ currency: "USD" })).id,
				order: 4,
			},
		],
	});
	await adminDb.needsYouSnooze.create({
		data: {
			id: randomUUID(),
			userId,
			itemId: `recurring_due:${ledger.templateIds[0]}`,
			until: at("2026-12-25T03:00:00Z"),
		},
	});
	const fee = await fixtureDb.expense.create({
		data: {
			userId,
			title: "Bank fee, \u00f1and\u00fa \u{1F9FE}",
			description: "line one\nline two",
			amount: D("3.10"),
			currency: "USD",
			date: at("2026-05-05T12:00:00.123Z"),
			amountInUSD: D("3.10"),
			exchangeRate: D(1),
			pricingSource: "manual",
		},
	});
	await fixtureDb.transfer.create({
		data: {
			userId,
			kind: "EXCHANGE",
			date: at("2026-05-05T12:00:00Z"),
			fromAccountId: account,
			fromAmount: D("145000"),
			fromCurrency: "ARS",
			toAccountId: other,
			toAmount: D("100"),
			toCurrency: "USD",
			feeExpenseId: fee.id,
			countedFromUnits: D("10.5"),
			note: "Cambio en el caf\u00e9",
			legs: {
				create: [
					{
						userId,
						accountId: account,
						currency: "ARS",
						amount: D("-145000"),
						date: at("2026-05-05T12:00:00Z"),
						source: "TRANSFER",
					},
					{
						userId,
						accountId: other,
						currency: "USD",
						amount: D("100"),
						countedUnits: D("40"),
						date: at("2026-05-05T12:00:00Z"),
						source: "TRANSFER",
					},
				],
			},
		},
	});
	await adminDb.user.update({
		where: { id: userId },
		data: {
			monthlyIncome: D("2500.00"),
			monthlyIncomeCurrency: "ARS",
			defaultAccounts: { ARS: account, USD: other },
		},
	});
}

async function seedBookRest(ledger: ParityLedger): Promise<void> {
	const { userId, bookId, envelopeIds, expenseIds, accountIds } = ledger;
	const [a = "", b = ""] = envelopeIds;
	const [spent = "", income = "", hidden = ""] = expenseIds;
	const envelope = await adminDb.envelope.findUniqueOrThrow({
		where: { id: a },
		select: { groupId: true },
	});
	// Rows that name each other, which a restore cannot write in one order.
	await adminDb.envelope.update({
		where: { id: a },
		data: {
			leftoverRule: "SWEEP",
			leftoverSweepToId: b,
			targetTemplateId: ledger.templateIds[0],
			wealthAccountId: accountIds[1],
			limitUndo: { targetAmount: "10.50", at: 1.25 },
		},
	});
	await adminDb.envelope.update({
		where: { id: b },
		data: { leftoverRule: "SWEEP", leftoverSweepToId: a, icon: "leaf" },
	});
	if (envelope.groupId)
		await adminDb.envelopeGroup.update({
			where: { id: envelope.groupId },
			data: { mainEnvelopeId: a },
		});
	await adminDb.expense.update({
		where: { id: spent },
		data: { budgetEnvelopeId: b },
	});
	await adminDb.budgetBook.update({
		where: { id: bookId },
		data: { startingBalanceExpenseId: income, legacyHiddenIds: [hidden] },
	});
	const month = 202601;
	const moved = randomUUID();
	await fixtureDb.budgetMovement.create({
		data: {
			id: moved,
			bookId,
			month,
			fromEnvelopeId: a,
			toEnvelopeId: b,
			amount: D("25.00"),
			kind: "MOVE",
			sourceExpenseId: spent,
			note: "for the \u2708 trip",
			actorUserId: userId,
		},
	});
	await adminDb.budgetMovement.create({
		data: {
			// Sorts before the row it names, so an id order would not do either.
			id: `0-${randomUUID()}`,
			bookId,
			month,
			fromEnvelopeId: b,
			toEnvelopeId: a,
			amount: D("25"),
			kind: "UNDO",
			revertsId: moved,
			actorUserId: userId,
		},
	});
	await adminDb.budgetDraft.create({
		data: {
			id: randomUUID(),
			bookId,
			month: 202702,
			lines: [{ envelopeId: a, amountMinor: 1200 }],
			createdById: userId,
		},
	});
	await fixtureDb.incomeRule.create({
		data: {
			id: randomUUID(),
			bookId,
			sortOrder: 1,
			name: "Ahorro",
			matchKind: "TITLE",
			matchTitle: "sueldo",
			action: "PERCENT",
			value: D("20.0"),
			envelopeId: b,
		},
	});
	await adminDb.incomeRuleRun.create({
		data: {
			expenseId: income,
			bookId,
			record: { rules: [], minor: 5 },
			fingerprint: "f1",
		},
	});
	await adminDb.payoffPlan.create({
		data: {
			id: randomUUID(),
			bookId,
			strategy: "CUSTOM",
			extraMonthly: D("50.250"),
			customOrder: [accountIds[4] ?? ""],
			envelopeId: b,
		},
	});
	await fixtureDb.envelopeChange.create({
		data: {
			id: randomUUID(),
			bookId,
			kind: "UPDATE",
			envelopeId: a,
			previousName: "Old n\u00e1me",
			before: { name: true, sortOrder: 2 },
			actorUserId: userId,
		},
	});
}

/** The rows of other tables that point at the person's categories and envelopes. */
export interface SharedLinks {
	/** The person's own share, filed under a category of theirs. */
	shareId: string;
	/** A shared expense the person made, filed under a category of theirs. */
	sharedId: string;
	/** The person's membership of a project whose shares go to one envelope. */
	membershipId: string;
	/** Their membership of a project that is not in their budget: no envelope. */
	outOfBudgetId: string;
	/** Bob's membership of a third project, with a choice of his own. */
	bobMembershipId: string;
	/** A balance the person let go, charged to an envelope. */
	forgivenId: string;
}

async function seedLinks(ledger: ParityLedger): Promise<SharedLinks> {
	const { userId, bobId, categoryIds, envelopeIds } = ledger;
	const shared = await fixtureDb.sharedTransaction.create({
		data: {
			description: "Dinner with Bob",
			amount: D("80"),
			currency: "USD",
			date: at("2026-06-01T20:00:00Z"),
			categoryId: categoryIds[0],
			paidByType: "user",
			paidById: userId,
			createdByType: "user",
			createdById: userId,
			splitParticipants: {
				create: [
					{
						participantType: "user",
						participantId: userId,
						shareAmount: D("40"),
						verificationStatus: "ACCEPTED",
						categoryId: categoryIds[1],
						categorySource: "USER",
					},
					{
						participantType: "user",
						participantId: bobId,
						shareAmount: D("40"),
						verificationStatus: "ACCEPTED",
						categoryId: ledger.bobCategory,
						categorySource: "NAME_MATCH",
					},
				],
			},
		},
		include: { splitParticipants: true },
	});
	// One project to an envelope and out of the reports, one out of the budget
	// (no envelope to find it by), one left as it is. Bob has a choice of his own.
	const [first, second] = await adminDb.projectParticipant.findMany({
		where: { participantType: "user", participantId: userId },
		orderBy: { id: "asc" },
	});
	if (!first || !second) throw new Error("the ledger has no two projects");
	await adminDb.projectParticipant.update({
		where: { id: first.id },
		data: {
			budgetRouting: "ENVELOPE",
			budgetEnvelopeId: envelopeIds[2],
			excludeFromAnalytics: true,
		},
	});
	await adminDb.projectParticipant.update({
		where: { id: second.id },
		data: { budgetRouting: "NOT_IN_BUDGET", excludeFromAnalytics: false },
	});
	const plain = await fixtureDb.project.create({
		data: {
			name: "Left alone",
			createdById: bobId,
			participants: {
				create: [
					{ participantType: "user", participantId: userId },
					{
						participantType: "user",
						participantId: bobId,
						budgetRouting: "NOT_IN_BUDGET",
						excludeFromAnalytics: true,
					},
				],
			},
		},
		include: { participants: true },
	});
	const paymentId = randomUUID();
	await adminDb.payment.create({
		data: {
			id: paymentId,
			payerType: "user",
			payerId: bobId,
			payeeType: "user",
			payeeId: userId,
			amount: D(0),
			currency: "USD",
			paidOn: at("2026-06-02T00:00:00Z"),
			recordedByType: "user",
			recordedById: userId,
			status: "FINALIZED",
		},
	});
	const forgiven = await adminDb.settlement.create({
		data: {
			fromParticipantType: "user",
			fromParticipantId: bobId,
			toParticipantType: "user",
			toParticipantId: userId,
			amount: D("7.5"),
			currency: "USD",
			kind: "FORGIVE",
			status: "FINALIZED",
			confirmedByPayer: true,
			confirmedByPayee: true,
			paymentGroupId: paymentId,
			forgiveEnvelopeId: envelopeIds[3],
		},
	});
	return {
		shareId:
			shared.splitParticipants.find((p) => p.participantId === userId)?.id ??
			"",
		sharedId: shared.id,
		membershipId: first.id,
		outOfBudgetId: second.id,
		bobMembershipId:
			plain.participants.find((p) => p.participantId === bobId)?.id ?? "",
		forgivenId: forgiven.id,
	};
}

/** Fills the sealed tables the parity ledger leaves empty. Rates must be seeded. */
export async function seedRest(ledger: ParityLedger): Promise<SharedLinks> {
	await seedPersonalRest(ledger);
	await seedBookRest(ledger);
	return seedLinks(ledger);
}
