/**
 * GET /api/v1/sync/shared-rows on Postgres, through the real handler: which
 * rows the caller gets, which columns of other people stay out, who may call
 * it and the 304. The expected rows are written down by hand from the seed.
 */
import { randomUUID } from "node:crypto";
import { contract, SCOPES } from "@retrospend/api-contract";
import {
	nullColumnsOf,
	type SharedRow,
	type SharedRowModel,
	sharedRowSpec,
} from "@retrospend/api-contract/protection-shared-rows";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
	adminDb,
	asKey,
	asMobile,
	call,
	createTestUser,
	expectBody,
	expectProblem,
	fixtureDb,
	webCookieFor,
} from "../../core/__tests__/harness";
import { endsWithProtectionOff } from "~/test/protected-accounts";

endsWithProtectionOff();

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));

/** Its own address, so the per-IP limit the other v1 files share is never used up. */
const OWN_IP = { "x-forwarded-for": "198.51.100.94" };
const DAY = new Date("2026-10-05T12:00:00Z");

const person = async () => (await createTestUser()).user.id;
const user = (id: string) => ({
	participantType: "user" as const,
	participantId: id,
});

/** A project with a guest, an invite link and these members. */
async function project(owner: string, others: string[], isPublic = false) {
	const made = await fixtureDb.project.create({
		data: {
			name: "Trip",
			createdById: owner,
			visibility: isPublic ? "PUBLIC" : "PRIVATE",
			participants: {
				create: [owner, ...others].map((id) => ({
					...user(id),
					role: id === owner ? ("ORGANIZER" as const) : ("CONTRIBUTOR" as const),
					excludeFromAnalytics: true,
					budgetRouting: "NOT_IN_BUDGET" as const,
				})),
			},
			billingPeriods: {
				create: { label: "October", startDate: DAY, endDate: DAY },
			},
		},
		include: { billingPeriods: true },
	});
	const link = await adminDb.magicLink.create({
		data: { projectId: made.id, createdById: owner },
	});
	const guest = await fixtureDb.guestSession.create({
		data: {
			name: "Gus",
			email: `${randomUUID()}@guest.invalid`,
			magicLinkId: link.id,
			projectId: made.id,
			sessionToken: randomUUID(),
		},
	});
	await adminDb.projectParticipant.create({
		data: {
			projectId: made.id,
			participantType: "guest",
			participantId: guest.id,
			role: "VIEWER",
		},
	});
	// Removed from the project since: only the session row is left.
	await fixtureDb.guestSession.create({
		data: {
			name: "Removed",
			email: `${randomUUID()}@guest.invalid`,
			magicLinkId: link.id,
			projectId: made.id,
			sessionToken: randomUUID(),
		},
	});
	return {
		id: made.id,
		period: made.billingPeriods[0]?.id ?? "",
		guest: guest.id,
	};
}

const category = async (userId: string, name: string) =>
	(await fixtureDb.category.create({ data: { userId, name, color: "blue" } })).id;

async function expense(
	payer: string,
	people: string[],
	extra: { projectId?: string; categoryId?: string; shareCategory?: string } = {},
) {
	const { shareCategory, ...rest } = extra;
	const made = await fixtureDb.sharedTransaction.create({
		data: {
			description: "Dinner",
			amount: "30.50",
			currency: "USD",
			date: DAY,
			receiptUrl: "https://example.com/receipt",
			paidByType: "user",
			paidById: payer,
			createdByType: "user",
			createdById: payer,
			...rest,
			splitParticipants: {
				create: people.map((id) => ({
					...user(id),
					shareAmount: "15.25",
					hasUnseenChanges: true,
					...(id === payer &&
						shareCategory && {
							categoryId: shareCategory,
							categorySource: "USER" as const,
						}),
				})),
			},
		},
	});
	return made.id;
}

async function payment(from: string, to: string, projectId?: string) {
	const id = randomUUID();
	await fixtureDb.payment.create({
		data: {
			id,
			payerType: "user",
			payerId: from,
			payeeType: "user",
			payeeId: to,
			amount: "5",
			currency: "USD",
			paidOn: new Date("2026-10-06T00:00:00Z"),
			note: "private words",
			recordedByType: "user",
			recordedById: from,
			settlements: {
				create: {
					fromParticipantType: "user",
					fromParticipantId: from,
					toParticipantType: "user",
					toParticipantId: to,
					amount: "5",
					currency: "USD",
					projectId,
				},
			},
		},
	});
	return id;
}

const pull = async (headers: Record<string, string>) =>
	(
		await expectBody<{ rows: SharedRow[] }>(
			await call("/sync/shared-rows", { headers: { ...OWN_IP, ...headers } }),
			contract.sync.sharedRows,
		)
	).rows;

const idsOf = (rows: SharedRow[], table: SharedRowModel) =>
	rows
		.filter((r) => r.table === table)
		.map((r) => r.row.id)
		.sort();
const rowOf = (rows: SharedRow[], table: SharedRowModel, id: string) =>
	rows.find((r) => r.table === table && r.row.id === id)?.row;

async function seed() {
	const [ann, bob, eve, cara, dan] = await Promise.all(
		Array.from({ length: 5 }, person),
	);
	const at = { ann, bob, eve, cara, dan } as Record<
		"ann" | "bob" | "eve" | "cara" | "dan",
		string
	>;
	const trip = await project(at.bob, [at.ann, at.eve]);
	// Strangers, one of their projects public: row-level security lets any
	// signed-in person read its row, its members and its guests.
	const theirs = await project(at.cara, [at.dan], true);
	const shadow = async (createdById: string) =>
		(
			await fixtureDb.shadowProfile.create({
				data: { createdById, name: "Sam", email: "sam@x.invalid", phone: "123" },
			})
		).id;
	const mySam = await shadow(at.ann);
	const caraSam = await shadow(at.cara);
	const bobCategory = await category(at.bob, "Bob's secret");
	const annCategory = await category(at.ann, "Mine");
	const bobPaid = await expense(at.bob, [at.bob, at.ann], {
		projectId: trip.id,
		categoryId: bobCategory,
		shareCategory: bobCategory,
	});
	const annPaid = await expense(at.ann, [at.ann, at.bob], {
		categoryId: annCategory,
		shareCategory: annCategory,
	});
	// In Ann's project, but nothing to do with her.
	const notHers = await expense(at.bob, [at.bob, at.eve], {
		projectId: trip.id,
	});
	const strangers = await expense(at.cara, [at.cara, at.dan]);
	const paid = await payment(at.bob, at.ann, trip.id);
	const othersPaid = await payment(at.eve, at.bob, trip.id);
	const ask = await fixtureDb.fixRequest.create({
		data: {
			id: randomUUID(),
			transactionId: annPaid,
			requestedByType: "user",
			requestedById: at.bob,
			askedType: "user",
			askedId: at.ann,
		},
	});
	return {
		...at,
		trip,
		theirs,
		mySam,
		caraSam,
		bobPaid,
		annPaid,
		notHers,
		strangers,
		paid,
		othersPaid,
		ask: ask.id,
	};
}

describe("GET /sync/shared-rows", () => {
	let s: Awaited<ReturnType<typeof seed>>;
	let rows: SharedRow[];

	beforeAll(async () => {
		s = await seed();
		rows = await pull(await asMobile(s.ann));
	});

	it("P32: sends the caller's shared rows and nobody else's", () => {
		expect.soft(idsOf(rows, "SharedTransaction")).toEqual(
			[s.bobPaid, s.annPaid].sort(),
		);
		expect.soft(
			new Set(
				rows
					.filter((r) => r.table === "SplitParticipant")
					.map((r) => r.row.transactionId),
			),
		).toEqual(new Set([s.bobPaid, s.annPaid]));
		expect.soft(idsOf(rows, "Payment")).toEqual([s.paid]);
		expect.soft(
			rows
				.filter((r) => r.table === "Settlement")
				.map((r) => r.row.paymentGroupId),
		).toEqual([s.paid]);
		expect.soft(idsOf(rows, "Project")).toEqual([s.trip.id]);
		expect.soft(idsOf(rows, "BillingPeriod")).toEqual([s.trip.period]);
		expect.soft(
			rows
				.filter((r) => r.table === "ProjectParticipant")
				.map((r) => r.row.participantId)
				.sort(),
		).toEqual([s.ann, s.bob, s.eve, s.trip.guest].sort());
		expect.soft(idsOf(rows, "GuestSession")).toEqual([s.trip.guest]);
		expect.soft(idsOf(rows, "ShadowProfile")).toEqual([s.mySam]);
		expect.soft(idsOf(rows, "FixRequest")).toEqual([s.ask]);
		expect.soft(idsOf(rows, "User")).toEqual([s.ann, s.bob, s.eve].sort());
	});

	it("P34: sends no category, envelope, contact detail or guest link, on any row", () => {
		for (const { table, row } of rows)
			for (const column of nullColumnsOf(table))
				expect(row[column], `${table}.${column}`).toBeNull();
		const text = JSON.stringify(rows);
		for (const secret of ["secret", "sam@x.invalid", "guest.invalid", "example.com"])
			expect(text).not.toContain(secret);
	});

	it("leaves another person's own settings out, and keeps the caller's", () => {
		const own = (table: SharedRowModel) =>
			Object.keys(sharedRowSpec(table).own ?? {});
		const mine = (r: SharedRow) =>
			r.table === "User"
				? r.row.id === s.ann
				: r.row.participantType === "user" && r.row.participantId === s.ann;
		let others = 0;
		for (const r of rows)
			for (const column of own(r.table)) {
				expect(Object.hasOwn(r.row, column), `${r.table}.${column}`).toBe(
					mine(r),
				);
				if (!mine(r)) others++;
			}
		expect(others).toBeGreaterThan(10);
		expect(rowOf(rows, "User", s.ann)).toMatchObject({ homeCurrency: "USD" });
		expect(rowOf(rows, "SharedTransaction", s.bobPaid)).toMatchObject({
			description: "Dinner",
			amount: "30.5",
			date: DAY.toISOString(),
		});
	});

	it("answers 304 to the tag of the last answer until a shared row changes", async () => {
		const headers = { ...OWN_IP, ...(await asMobile(s.ann)) };
		const first = await call("/sync/shared-rows", { headers });
		const etag = first.headers.get("etag") ?? "";
		expect(etag).toMatch(/^".{43}"$/);
		const again = () =>
			call("/sync/shared-rows", {
				headers: { ...headers, "if-none-match": etag },
			});
		expect((await again()).status).toBe(304);
		await adminDb.splitParticipant.updateMany({
			where: { transactionId: s.bobPaid, participantId: s.ann },
			data: { verificationStatus: "ACCEPTED" },
		});
		expect((await again()).status).toBe(200);
	});

	it("is for phone sessions only, a protected account's included, never a token", async () => {
		await expectProblem(
			await call("/sync/shared-rows", { headers: OWN_IP }),
			401,
			"unauthenticated",
		);
		await expectProblem(
			await call("/sync/shared-rows", {
				headers: { ...OWN_IP, ...(await asKey(s.ann, [...SCOPES])) },
			}),
			403,
			"missing_scope",
		);
		await adminDb.user.update({
			where: { id: s.ann },
			data: { protectionState: "ON" },
		});
		await expectProblem(
			await call("/sync/shared-rows", {
				headers: { ...OWN_IP, ...(await webCookieFor(s.ann)) },
			}),
			403,
			"missing_scope",
		);
		const phone = await pull(await asMobile(s.ann));
		expect(idsOf(phone, "SharedTransaction")).toEqual(
			[s.bobPaid, s.annPaid].sort(),
		);
	});
});
