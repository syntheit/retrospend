/**
 * A shared write that waits for somebody else's long transaction (turning
 * protection on holds the user row of a person on the cost). Every path waits
 * for 15 seconds, and one that runs out of them answers "busy, try again" in
 * both transports: nothing was booked, and the same request goes through later.
 */
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { sharedTransactionRouter } from "~/server/api/routers/shared-transaction";
import { createCallerFactory } from "~/server/api/trpc";
import {
	asMobile,
	call,
	expectProblem,
} from "~/server/api/v1/core/__tests__/harness";
import { adminDb } from "~/test/pg-harness";
import {
	addMember,
	seedExpense,
	seedGuest,
	seedTrip,
	type Trip,
} from "../project/__tests__/trip-fixture";
import { removeParticipant } from "../project/members.service";
import { SettlementService } from "./settlement.service";
import { VerificationService } from "./verification.service";

vi.setConfig({ testTimeout: 90_000 });
vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined, getAll: () => [] }),
}));
vi.mock("~/server/mailer", () => ({ sendEmail: vi.fn(async () => {}) }));

let trip: Trip;
let guestId: string;
let guest: { create(input: object): Promise<unknown> };

beforeAll(async () => {
	trip = await seedTrip();
	const seeded = await seedGuest(trip);
	guestId = seeded.guest.id;
	guest = createCallerFactory(sharedTransactionRouter)({
		db: adminDb,
		session: null,
		headers: new Headers({ "x-guest-token": seeded.token }),
	} as never) as never;
	await giveBudget(trip.ana.user.id);
});

/** A budget to mark is what makes a shared write wait for the user row. */
const giveBudget = (userId: string) =>
	adminDb.budgetBook.create({
		data: {
			currency: "BRL",
			startDate: new Date("2026-01-01T00:00:00Z"),
			startMonth: 202601,
			createdById: userId,
			members: { create: { userId } },
		},
	});

const ana = () => ({ type: "user", id: trip.ana.user.id });

/** Runs `write` while these people's user rows are locked for `ms`. */
async function heldFor<T>(
	ms: number,
	write: () => Promise<T>,
	people = [trip.ana.user.id],
): Promise<T> {
	const holder = new Client({ connectionString: process.env.DATABASE_URL });
	await holder.connect();
	try {
		await holder.query("BEGIN");
		await holder.query(
			`SELECT 1 FROM "user" WHERE "id" = ANY($1) FOR NO KEY UPDATE`,
			[people],
		);
		const answer = write();
		answer.catch(() => undefined);
		await new Promise((r) => setTimeout(r, ms));
		await holder.query("COMMIT");
		return await answer;
	} finally {
		await holder.end();
	}
}

const booked = async (description: string) => {
	const rows = await adminDb.sharedTransaction.findMany({
		where: { projectId: trip.project.id },
		select: { description: true },
	});
	return rows.filter((r) => r.description === description).length;
};

const byGuest = (description: string) =>
	guest.create({
		amount: 30,
		currency: "BRL",
		description,
		date: new Date("2026-10-10T12:00:00Z"),
		paidBy: { participantType: "guest", participantId: guestId },
		splitWith: [
			{ participantType: "guest", participantId: guestId },
			{ participantType: "user", participantId: trip.ana.user.id },
		],
		splitMode: "EQUAL",
		projectId: trip.project.id,
	});

describe("a shared write that waits for a long transaction", () => {
	it("a guest's goes through after 7 seconds, past the default limit of 5", async () => {
		await heldFor(7_000, () => byGuest("Guest taxi"));
		expect(await booked("Guest taxi")).toBe(1);
	});

	it("so do an answer to many shares, a payment recorded, confirmed, rejected or squared up, and a removal from a project", async () => {
		// One trip each, so none waits for another.
		const trips: Trip[] = [];
		for (let i = 0; i < 6; i++) trips.push(await seedTrip());
		const [many, record, confirm, reject, square, removal] = trips as [
			Trip,
			Trip,
			Trip,
			Trip,
			Trip,
			Trip,
		];
		for (const t of trips) await giveBudget(t.ana.user.id);
		const person = (t: Trip, who: "ana" | "ben") => ({
			type: "user" as const,
			id: t[who].user.id,
		});
		const participant = (t: Trip, who: "ana" | "ben") => ({
			participantType: "user" as const,
			participantId: t[who].user.id,
		});
		const settling = (t: Trip, who: "ana" | "ben") =>
			new SettlementService(t[who].db, t[who].user.id);
		/** Ben says he paid Ana, and she has not answered. */
		const claim = async (t: Trip) => {
			await settling(t, "ben").initiateSettlement({
				toParticipant: participant(t, "ana"),
				amount: 10,
				currency: "BRL",
			});
			return (
				await adminDb.settlement.findFirstOrThrow({
					where: { toParticipantId: t.ana.user.id, status: "PROPOSED" },
					select: { id: true },
				})
			).id;
		};
		const taxi = await seedExpense(many.project.id, {
			description: "Taxi",
			amount: "20",
			currency: "BRL",
			date: "2026-10-13",
			paidBy: person(many, "ben"),
			splits: [
				{ ...person(many, "ana"), share: "10", status: "PENDING" },
				{ ...person(many, "ben"), share: "10" },
			],
		});
		const [confirmed, rejected] = [await claim(confirm), await claim(reject)];
		// Even overall, with 40 owed each way in two projects: what squaring up is for.
		const rent = await adminDb.project.create({
			data: { name: "Rent", createdById: square.ana.user.id },
		});
		for (const who of ["ana", "ben"] as const)
			await addMember(rent.id, "user", square[who].user.id, "ORGANIZER");
		for (const [projectId, payer] of [
			[square.project.id, "ana"],
			[rent.id, "ben"],
		] as const)
			await seedExpense(projectId, {
				description: "Shared",
				amount: "80",
				currency: "UYU",
				date: "2026-10-01",
				paidBy: person(square, payer),
				splits: [
					{ ...person(square, "ana"), share: "40" },
					{ ...person(square, "ben"), share: "40" },
				],
			});
		// Ben's project, and he takes Ana off it.
		const bens = await adminDb.project.create({
			data: { name: "Move", createdById: removal.ben.user.id },
		});
		for (const who of ["ana", "ben"] as const)
			await addMember(bens.id, "user", removal[who].user.id, "ORGANIZER");
		const writes: Record<string, () => Promise<unknown>> = {
			many: () =>
				new VerificationService(
					many.ana.db,
					participant(many, "ana"),
				).bulkAccept([taxi.id]),
			record: () =>
				settling(record, "ana").initiateSettlement({
					toParticipant: participant(record, "ben"),
					direction: "incoming",
					amount: 10,
					currency: "BRL",
				}),
			confirm: () => settling(confirm, "ana").confirmSettlement(confirmed),
			reject: () => settling(reject, "ana").rejectSettlement(rejected),
			square: () =>
				settling(square, "ana").squareUpProjects({
					toParticipant: participant(square, "ben"),
					currency: "UYU",
				}),
			remove: () =>
				removeParticipant(
					removal.ben.db,
					{ userId: removal.ben.user.id },
					"ORGANIZER",
					{ projectId: bens.id, ...participant(removal, "ana") },
				),
		};
		const started = performance.now();
		const waited: Record<string, boolean> = {};
		const answers = await heldFor(
			7_000,
			() =>
				Promise.all(
					Object.entries(writes).map(async ([name, write]) => {
						const said = await write().then(
							() => "done",
							(error: unknown) => String(error),
						);
						waited[name] = performance.now() - started > 6_500;
						return [name, said];
					}),
				),
			trips.map((t) => t.ana.user.id),
		);
		const all = (value: unknown) =>
			Object.fromEntries(Object.keys(writes).map((name) => [name, value]));
		expect(Object.fromEntries(answers)).toEqual(all("done"));
		// Each one really waited, so the limit is what was tested.
		expect(waited).toEqual(all(true));
	});

	it("answers 503 busy past 15 seconds, books nothing, and the same request books once", async () => {
		const headers = await asMobile(trip.ana.user.id);
		const key = randomUUID();
		const add = () =>
			call("/shared-expenses", {
				method: "POST",
				headers,
				idempotent: key,
				body: {
					amount: "900",
					currency: "BRL",
					description: "Ferry",
					date: "2026-10-10",
					paidBy: ana(),
					splitWith: [ana(), { type: "guest", id: guestId }],
					splitMode: "EQUAL",
					projectId: trip.project.id,
				},
			});
		const [api, web] = await heldFor(17_000, () =>
			Promise.all([
				add(),
				byGuest("Guest ferry").then(
					() => null,
					(error: unknown) => error as { code?: string; message?: string },
				),
			]),
		);
		expect(Number(api.headers.get("retry-after"))).toBeGreaterThan(0);
		await expectProblem(api, 503, "busy");
		expect(web).toMatchObject({
			code: "SERVICE_UNAVAILABLE",
			message: "The server is busy. Try again.",
		});
		expect([await booked("Ferry"), await booked("Guest ferry")]).toEqual([
			0, 0,
		]);
		const again = await add();
		expect(again.status, await again.clone().text()).toBe(201);
		// A second retry replays the answer.
		expect((await add()).status).toBe(201);
		expect(await booked("Ferry")).toBe(1);
	});
});
