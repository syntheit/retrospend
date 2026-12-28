/**
 * The people of the attack walks. Each has a full ledger (a row in every
 * personal table) and, in every table that has an `id`, one row under the same
 * id: `ids.own`, a thing they made themselves. `ids.shared` is the same for
 * the things their friend made with them in it. So a test can fill any id field
 * of any route, known or added later, without a list of what it names: the
 * caller's id is a thing of theirs, the victim's id one of the victim's.
 */
import { randomUUID } from "node:crypto";
import type { MappedModel } from "~/server/crypto/fields";
import { mappedColumns } from "~/server/crypto/fields";
import { newCredential } from "~/server/services/auth/credential";
import { fullAccount } from "~/server/services/protection/switch-test-support";
import { madeCredential } from "~/test/credentials";
import { type Ctx, delegateOf, SEEDERS } from "~/test/mapped-seeders";
import { adminDb, fixtureDb } from "~/test/pg-harness";
import { readSchema } from "~/test/prisma-schema";
import type { Base } from "./changes";

export interface Person {
	userId: string;
	friendId: string;
	/** `own` and `shared` are cuids. Some fields take a UUID only: `uuid` is the id of one more row of theirs in each table. */
	ids: { own: string; shared: string; uuid: string };
	/** What a body has to say right to be let through. */
	facts: Facts;
	/** Every id of a row of theirs or of their friend's, and the two user ids. */
	everyId: ReadonlySet<string>;
}

export interface Facts {
	email: string;
	/** The credential text they sign in with. */
	password: string;
	projectName: string;
	/** The day their recurring expense (`own`) is due. */
	due: Date;
	/** Money in of theirs. */
	incomeId: string;
	/** A public exchange rate. */
	rateId: string;
	/** A card they owe on. */
	debtId: string;
	/** A category nothing is filed under. */
	spareCategoryId: string;
	/** A fix they asked their friend for; it is under a UUID. */
	requestId: string;
}

/** Planted in every text and on several amounts of the victim; no answer to a stranger may hold one. */
export const PLANTED = {
	/** In what is theirs alone. */
	word: "quebrachal",
	/** In what they share with their friend. */
	sharedWord: "algarrobal",
	/** As the server stores it, and its minor units. */
	amounts: ["7391846.25", "739184625"],
	sharedAmounts: ["5820173.75", "582017375"],
};

const TABLES = new Map(readSchema().map((m) => [m.name, m.table]));
const tableOf = (model: string) => `"public"."${TABLES.get(model)}"`;
const ago = (days: number) => new Date(Date.now() - days * 86_400_000);

/** Rows of the ledger that become the person's `own` and `shared` one; the rest are taken as they come. */
type Ledger = Awaited<ReturnType<typeof fullAccount>>["ledger"];
type Picks = Record<string, readonly string[]>;

/** Rows other people read and write too. */
const SHARED = new Set(
	[
		"AuditLogEntry",
		"BillingPeriod",
		"FixRequest",
		"GuestSession",
		"MagicLink",
		"Payment",
		"Project",
		"ProjectParticipant",
		"Settlement",
		"ShadowProfile",
		"SharedTransaction",
		"SplitParticipant",
	].map(tableOf),
);
export const isShared = (table: string) => SHARED.has(table);

async function shareThings(
	userId: string,
	friendId: string,
	ids: Person["ids"],
	planted: boolean,
): Promise<void> {
	const { own, shared, uuid } = ids;
	const at = async () => own;
	const ctx: Ctx = {
		owner: userId,
		project: at,
		book: at,
		envelope: at,
		sharedTx: at,
		shadow: at,
		magicLink: at,
	};
	const make = async (
		model: MappedModel,
		id: string,
		more: Record<string, unknown> = {},
	) => {
		const data = { ...(await SEEDERS[model](ctx)), id, ...more };
		await delegateOf(adminDb, model).create({ data });
	};
	const member = (
		projectId: string,
		participantId: string,
		role: "ORGANIZER" | "EDITOR",
		id: string = randomUUID(),
	) =>
		adminDb.projectParticipant.create({
			data: { id, projectId, participantType: "user", participantId, role },
		});
	const money = planted ? { amount: PLANTED.sharedAmounts[0] } : {};

	await make("Project", own, {
		name: "Trip",
		primaryCurrency: "ARS",
		billingCycleLength: "MONTHLY",
	});
	await make("Project", shared, { createdById: friendId });
	await member(own, userId, "ORGANIZER", own);
	await member(own, friendId, "EDITOR", shared);
	await member(shared, friendId, "ORGANIZER");
	await member(shared, userId, "EDITOR");
	await make("ShadowProfile", own);
	await make("ShadowProfile", shared, { createdById: friendId });
	await adminDb.magicLink.create({
		data: { id: own, projectId: own, createdById: userId },
	});
	await make("GuestSession", own);
	await adminDb.projectParticipant.create({
		data: { projectId: own, participantType: "guest", participantId: own },
	});
	await make("BillingPeriod", own, { status: "CLOSING" });
	await make("BillingPeriod", shared, {
		startDate: ago(3),
		endDate: ago(-27),
	});
	// One cost the person made, one of their friend's that waits for their word.
	const split = (id: string, transactionId: string, participantId: string) =>
		adminDb.splitParticipant.create({
			data: {
				id,
				transactionId,
				participantType: "user",
				participantId,
				shareAmount: "15000",
				verificationStatus:
					transactionId === shared && participantId === userId
						? "PENDING"
						: "ACCEPTED",
			},
		});
	await make("SharedTransaction", own, money);
	await split(own, own, userId);
	await split(randomUUID(), own, friendId);
	await make("SharedTransaction", shared, {
		projectId: null,
		paidById: friendId,
		createdById: friendId,
	});
	await split(shared, shared, userId);
	await split(randomUUID(), shared, friendId);
	// Their friend owes them this one, whatever the ledger says of other money.
	const owed = randomUUID();
	await make("SharedTransaction", owed, { projectId: null, currency: "EUR" });
	await split(randomUUID(), owed, userId);
	await split(randomUUID(), owed, friendId);
	const payment = (id: string, from: string, to: string) =>
		make("Payment", id, {
			payerId: from,
			payeeType: "user",
			payeeId: to,
			recordedById: from,
			...money,
		});
	await payment(own, userId, friendId);
	await payment(shared, friendId, userId);
	const settlement = (id: string, from: string, to: string) =>
		make("Settlement", id, {
			fromParticipantId: from,
			toParticipantType: "user",
			toParticipantId: to,
			paymentGroupId: id,
			projectId: null,
			rejectedReason: null,
			confirmedByPayer: true,
			...money,
		});
	await settlement(own, userId, friendId);
	await settlement(shared, friendId, userId);
	// Asked about others, so that `shared` can still be asked about.
	for (const id of [own, randomUUID()]) {
		const asked = randomUUID();
		await make("SharedTransaction", asked, {
			projectId: null,
			paidById: friendId,
			createdById: friendId,
		});
		await split(randomUUID(), asked, userId);
		await make("FixRequest", id, {
			transactionId: asked,
			askedType: "user",
			askedId: friendId,
			reply: null,
		});
	}
	for (const id of [shared, uuid])
		await make("FixRequest", id, {
			requestedById: friendId,
			askedType: "user",
			askedId: userId,
			reply: null,
		});
	await make("PaymentMethod", own);
	await make("Webhook", own);
	const event = await adminDb.apiEvent.create({
		data: {
			id: own,
			userId,
			actorUserId: userId,
			type: "expense.created",
			payload: { ids: { id: own }, amounts: [] },
		},
	});
	await adminDb.webhookDelivery.create({
		data: {
			id: own,
			webhookId: own,
			userId,
			eventId: event.id,
			eventType: "expense.created",
		},
	});
	await make("PushDevice", own);
	await make("ImportJob", own, {
		status: "READY_FOR_REVIEW",
		errorMessage: null,
	});
	await make("ImportJob", shared, { status: "QUEUED", errorMessage: null });
	await make("ExportJob", own, {
		status: "READY",
		expiresAt: ago(-2),
		storagePath: "exports/none",
	});
	await make("ErrorReport", own);
	await make("Feedback", own);
	await make("Apikey", own, { expiresAt: ago(-30) });
	await adminDb.notification.create({
		data: {
			id: own,
			userId,
			type: "EXPENSE_SPLIT",
			title: "A new cost",
			body: "Somebody added one",
		},
	});
	for (const id of [own, uuid])
		await adminDb.session.create({
			data: { id, userId, token: randomUUID(), expiresAt: ago(-30) },
		});
	await adminDb.usernameHistory.create({
		data: {
			id: own,
			userId,
			previousUsername: `old${own.slice(0, 8)}`,
			changedAt: ago(10),
		},
	});
}

/** The ledger's rows the budget, wealth and ledger routes are best tried with. */
async function picksOf(ledger: Ledger): Promise<Picks> {
	const { userId, bookId } = ledger;
	const envelopes = await adminDb.envelope.findMany({
		where: {
			bookId,
			archivedAt: null,
			kind: "MONTHLY",
			groupId: { not: null },
			wealthAccountId: null,
			leftoverSweepToId: null,
			sweptFrom: { none: {} },
			defaultOf: { none: {} },
			projectRoutes: { none: {} },
		},
		orderBy: { sortOrder: "asc" },
		take: 2,
	});
	const accounts = await adminDb.assetAccount.findMany({
		where: {
			userId,
			closedAt: null,
			currency: "ARS",
			type: { in: ["CASH", "INVESTMENT"] },
		},
		orderBy: { id: "asc" },
		take: 2,
	});
	const spent = await adminDb.expense.findMany({
		where: { userId, accountLegs: { none: {} }, category: { kind: "EXPENSE" } },
		orderBy: { date: "desc" },
		take: 2,
	});
	// This month's, so that it can be taken back, and a plan for the next one.
	const assigned = randomUUID();
	await adminDb.budgetMovement.create({
		data: {
			id: assigned,
			bookId,
			month: 202610,
			toEnvelopeId: envelopes[0]?.id,
			amount: "10000000",
			kind: "ASSIGN",
			actorUserId: userId,
		},
	});
	await adminDb.budgetDraft.updateMany({
		where: { bookId },
		data: { month: 202611 },
	});
	const ids = (rows: { id: string }[]) => rows.map((r) => r.id);
	return {
		[tableOf("BudgetBook")]: [bookId],
		[tableOf("BudgetMovement")]: [assigned],
		[tableOf("Envelope")]: ids(envelopes),
		[tableOf("EnvelopeGroup")]: envelopes.flatMap((e) => e.groupId ?? []),
		[tableOf("AssetAccount")]: ids(accounts),
		[tableOf("Expense")]: ids(spent),
		[tableOf("Category")]: ledger.categoryIds,
		[tableOf("RecurringTemplate")]: ledger.templateIds,
	};
}

async function factsOf({ userId }: Ledger, ids: Person["ids"]): Promise<Facts> {
	const user = await adminDb.user.findUniqueOrThrow({ where: { id: userId } });
	const credential = madeCredential();
	await adminDb.account.create({
		data: {
			id: randomUUID(),
			userId,
			accountId: userId,
			providerId: "credential",
			password: newCredential(credential.text),
		},
	});
	const template = await adminDb.recurringTemplate.findUniqueOrThrow({
		where: { id: ids.own },
	});
	const income = await adminDb.expense.findFirstOrThrow({
		where: {
			userId,
			direction: "IN",
			inType: "INCOME",
			date: { lt: new Date("2026-10-14T00:00:00Z") },
		},
		orderBy: { date: "desc" },
	});
	const rate = await adminDb.exchangeRate.findFirstOrThrow({
		where: { currency: "ARS" },
	});
	const debt = await adminDb.assetAccount.findFirstOrThrow({
		where: { userId, type: "LIABILITY_CREDIT_CARD", closedAt: null },
	});
	const spare = await fixtureDb.category.create({
		data: { userId, name: "Spare", color: "teal" },
	});
	const request = await adminDb.fixRequest.findFirstOrThrow({
		where: { requestedById: userId, id: { not: ids.own } },
	});
	return {
		debtId: debt.id,
		spareCategoryId: spare.id,
		requestId: request.id,
		email: user.email,
		password: credential.secret,
		projectName: "Trip",
		due: template.nextDueDate,
		incomeId: income.id,
		rateId: rate.id,
	};
}

const mapped = new Map<string, string[]>();
for (const [table, column] of mappedColumns()) {
	const key = `"public"."${table}"`;
	mapped.set(key, [...(mapped.get(key) ?? []), column]);
}

/** The name of a category stands on the shared costs filed under it, until its owner turns protection on. */
const isSeenByFriends = (table: string) =>
	isShared(table) || table === tableOf("Category");

/** Rows whose text any visitor may read, and tables that belong to nobody. */
const PUBLIC_TEXT = new Set([tableOf("User")]);
const NOBODYS = new Set(
	["ExchangeRate", "ExchangeRateHistory", "AppSettings", "SystemStatus"].map(
		tableOf,
	),
);
/** Keyed by something the request itself names, or by its person. */
const NOT_RENAMED = new Set(["User", "Session"].map(tableOf));

/**
 * Makes a person with a full ledger, gives one row of every table their `own`
 * id and, with `planted`, puts the planted word in every text that is theirs.
 */
export async function person(
	base: Base,
	seed: number,
	{ planted = false }: { planted?: boolean } = {},
): Promise<Person> {
	const before = new Set((await base.rows()).map((r) => r.table + r.text));
	// A young budget: every write of one measures all its months.
	const { ledger } = await fullAccount(seed, { monthsBack: 3, movements: 60 });
	const { userId, bobId: friendId } = ledger;
	const cuid = () => `c${randomUUID().replaceAll("-", "").slice(0, 24)}`;
	const ids = { own: cuid(), shared: cuid(), uuid: randomUUID() };
	const picks = await picksOf(ledger);
	if (planted)
		await adminDb.expense.update({
			where: { id: picks[tableOf("Expense")]?.[0] },
			data: { amount: PLANTED.amounts[0] },
		});
	await shareThings(userId, friendId, ids, planted);

	const theirs = (await base.rows())
		.filter((r) => !before.has(r.table + r.text) && !NOBODYS.has(r.table))
		.map((r) => ({ ...r, row: JSON.parse(r.text) as Record<string, unknown> }));
	const everyId = new Set([userId, friendId, ...Object.values(ids)]);
	const renamed = new Map<string, string>();
	const byTable = new Map<string, typeof theirs>();
	for (const r of theirs)
		byTable.set(r.table, [...(byTable.get(r.table) ?? []), r]);
	for (const [table, rows] of byTable) {
		if (NOT_RENAMED.has(table)) continue;
		const given = new Set<unknown>(Object.values(ids));
		const free = rows.filter(
			(r) => typeof r.row.id === "string" && !given.has(r.row.id),
		);
		const best = [
			...(picks[table] ?? []),
			// The friend's rows name the friend and not the person.
			...free.filter((r) => r.text.includes(userId)).map((r) => r.row.id),
			...free.filter((r) => !r.text.includes(friendId)).map((r) => r.row.id),
		] as string[];
		for (const id of Object.values(ids)) {
			if (rows.some((r) => r.row.id === id)) continue;
			const next = best.find((from) => !renamed.has(from));
			if (next) renamed.set(next, id);
		}
	}
	const words = new Set(theirs.map((r) => r.table + r.text));
	const any = new RegExp([...renamed.keys()].join("|"), "g");
	await base.rewrite((table, text) => {
		if (!words.has(table + text)) return text;
		let next = text;
		if (planted && !PUBLIC_TEXT.has(table)) {
			const row = JSON.parse(text) as Record<string, unknown>;
			let changed = false;
			for (const column of mapped.get(table) ?? []) {
				const value = row[column];
				if (typeof value !== "string" || /@|:\/\//.test(value)) continue;
				row[column] =
					`${isSeenByFriends(table) ? PLANTED.sharedWord : PLANTED.word} ${value}`;
				changed = true;
			}
			if (changed) next = JSON.stringify(row);
		}
		return next.replace(any, (id) => renamed.get(id) ?? id);
	});
	for (const { row } of theirs)
		if (typeof row.id === "string") everyId.add(row.id);
	for (const id of renamed.keys()) everyId.delete(id);
	return { userId, friendId, ids, everyId, facts: await factsOf(ledger, ids) };
}
