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
	seedGuest,
	seedTrip,
	type Trip,
} from "../project/__tests__/trip-fixture";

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
	// A budget to mark is what makes the write wait for the user row.
	await adminDb.budgetBook.create({
		data: {
			currency: "BRL",
			startDate: new Date("2026-01-01T00:00:00Z"),
			startMonth: 202601,
			createdById: trip.ana.user.id,
			members: { create: { userId: trip.ana.user.id } },
		},
	});
});

const ana = () => ({ type: "user", id: trip.ana.user.id });

/** Runs `write` while Ana's user row is locked for `ms`. */
async function heldFor<T>(ms: number, write: () => Promise<T>): Promise<T> {
	const holder = new Client({ connectionString: process.env.DATABASE_URL });
	await holder.connect();
	try {
		await holder.query("BEGIN");
		await holder.query(
			`SELECT 1 FROM "user" WHERE "id" = $1 FOR NO KEY UPDATE`,
			[trip.ana.user.id],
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
