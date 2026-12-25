/**
 * Push for a protected account: personal kinds never go out, shared ones
 * still do (its feed shows the same, events-visibility.pg.test.ts). Each step
 * is tested on its own, since the next one would hide a hole in it: the
 * recurring sweep by the drafts it makes, the queue by the rows it writes,
 * the worker by what it sends.
 */
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	arsUser,
	ref,
	seedShare,
	type TestUser,
} from "~/server/api/v1/__tests__/g3-fixtures";
import { endsWithProtectionOff } from "~/test/protected-accounts";
import { enqueuePushes, type PushDraft } from "./enqueue";
import { fanOutPushEvents } from "./fanout";
import { newPushData } from "./message";
import {
	addDevice,
	adminDb,
	allSendersConfig,
	appendOutboxEvent,
	deliveriesOf,
	fixtureDb,
	recordingSenders,
	sweepUntilPushed,
} from "./pg-fixtures";
import { raiseRecurringDue } from "./recurring";
import { processDuePushes } from "./worker";

endsWithProtectionOff();

vi.mock("./enqueue", async (importOriginal) => {
	const real = await importOriginal<typeof import("./enqueue")>();
	return { ...real, enqueuePushes: vi.fn(real.enqueuePushes) };
});

const config = allSendersConfig();
const NOW = new Date("2026-10-26T15:00:00Z");

const protect = (userId: string) =>
	adminDb.$executeRaw`UPDATE "user" SET "protectionState" = 'ON' WHERE "id" = ${userId}`;

const personal = (userId: string): PushDraft => ({
	userId,
	eventId: null,
	dedupeKey: randomUUID(),
	data: newPushData("recurring.due", {
		entity: { type: "recurring", id: "r1" },
		amount: { minor: 1550, currency: "ARS" },
	}),
});
const shared = (userId: string): PushDraft => ({
	userId,
	eventId: null,
	dedupeKey: randomUUID(),
	data: newPushData("payment.recorded", {
		entity: { type: "payment", id: "p1" },
		amount: { minor: 40000, currency: "ARS" },
	}),
});
const queue = (drafts: PushDraft[]) =>
	adminDb.$transaction((tx) => enqueuePushes(tx, config, drafts, NOW));
const typesFor = async (userId: string) =>
	(await deliveriesOf(userId)).map((d) => d.eventType).sort();

describe("push and protection", () => {
	let on: TestUser;
	let off: TestUser;

	beforeEach(async () => {
		// The worker takes any due delivery, other files' leftovers included.
		await adminDb.pushDelivery.deleteMany({});
		[on, off] = [await arsUser(), await arsUser()];
		for (const u of [on, off]) await addDevice(u.user.id, "APNS");
	});

	afterEach(async () => {
		// The recurring sweep reads every account's templates, so one left here
		// would be counted by the next file on this database.
		await adminDb.recurringTemplate.deleteMany({
			where: { userId: { in: [on.user.id, off.user.id] } },
		});
	});

	it("P23: does not read a protected account's recurring templates", async () => {
		for (const u of [on, off])
			await fixtureDb.recurringTemplate.create({
				data: {
					userId: u.user.id,
					name: "Rent",
					amount: "15.5",
					currency: "ARS",
					frequency: "MONTHLY",
					nextDueDate: new Date("2026-10-26T12:00:00Z"),
					autoPay: false,
				},
			});
		await protect(on.user.id);
		vi.mocked(enqueuePushes).mockClear();

		await raiseRecurringDue(config, NOW);

		const drafted = vi
			.mocked(enqueuePushes)
			.mock.calls.flatMap(([, , drafts]) => drafts.map((d) => d.userId));
		expect(drafted).toContain(off.user.id);
		expect(drafted).not.toContain(on.user.id);
	});

	it("P23: queues a shared push for a protected account, never a personal one", async () => {
		await protect(on.user.id);
		await queue(
			[on, off].flatMap((u) => [personal(u.user.id), shared(u.user.id)]),
		);
		expect(await typesFor(on.user.id)).toEqual(["payment.recorded"]);
		expect(await typesFor(off.user.id)).toEqual([
			"payment.recorded",
			"recurring.due",
		]);
	});

	it("tells a protected account about a shared expense, with its share", async () => {
		await protect(on.user.id);
		const tx = await seedShare(ref(off), ref(on), "1000", "ARS");
		await appendOutboxEvent(off.user.id, "shared_expense.created", tx.id);
		await sweepUntilPushed(() => fanOutPushEvents(config));
		expect((await deliveriesOf(on.user.id)).map((d) => d.payload)).toEqual([
			expect.objectContaining({
				type: "shared_expense.created",
				amount: { minor: 100000, currency: "ARS" },
			}),
		]);
	});

	it("P23: cancels a personal push queued before protection, and sends the shared one", async () => {
		await queue([personal(on.user.id), shared(on.user.id)]);
		await protect(on.user.id);
		const { sent, senders } = recordingSenders();

		await processDuePushes({ config, senders, now: NOW });

		expect(sent.map((s) => s.message.data.type)).toEqual(["payment.recorded"]);
		const rows = await deliveriesOf(on.user.id);
		expect(rows.find((d) => d.eventType === "recurring.due")).toMatchObject({
			status: "FAILED",
			nextAttemptAt: null,
			lastError: "protected_account",
		});
	});
});
