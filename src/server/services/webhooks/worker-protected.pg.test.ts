/**
 * A webhook delivery queued before the account turned protection on is
 * canceled when it comes due: nothing is sent, and neither the sealed url nor
 * the signing secret is opened. The fan-out's own check is tested in
 * fanout-protected.pg.test.ts.
 */
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { adminDb, createTestUser } from "~/test/pg-harness";
import { endsWithProtectionOff } from "~/test/protected-accounts";
import { openUrls } from "./open-urls";
import { decryptSecret, encryptSecret } from "./secret";
import { sendWebhook } from "./send";
import { processDueDeliveries } from "./worker";

endsWithProtectionOff();

vi.mock("./open-urls", async (importOriginal) => {
	const real = await importOriginal<typeof import("./open-urls")>();
	return { ...real, openUrls: vi.fn(real.openUrls) };
});
vi.mock("./secret", async (importOriginal) => {
	const real = await importOriginal<typeof import("./secret")>();
	return { ...real, decryptSecret: vi.fn(real.decryptSecret) };
});
vi.mock("./send", () => ({
	sendWebhook: vi.fn(async () => ({ ok: true, statusCode: 204 })),
}));

const NOW = new Date("2026-11-01T15:00:00Z");

const protect = (userId: string) =>
	adminDb.$executeRaw`UPDATE "user" SET "protectionState" = 'ON' WHERE "id" = ${userId}`;

async function queued() {
	const { user } = await createTestUser();
	const webhook = await adminDb.webhook.create({
		data: {
			id: randomUUID(),
			userId: user.id,
			name: "hook",
			url: `https://${user.id}.site.test/in`,
			eventTypes: [],
			secretCipher: encryptSecret("whsec_test"),
			secretStart: "whsec_test",
		},
	});
	const event = await adminDb.apiEvent.create({
		data: {
			userId: user.id,
			actorUserId: user.id,
			type: "expense.created",
			payload: { ids: {}, amounts: [], truncated: false },
			fannedOutAt: NOW,
		},
	});
	const delivery = await adminDb.webhookDelivery.create({
		data: {
			webhookId: webhook.id,
			userId: user.id,
			eventId: event.id,
			eventType: "expense.created",
			nextAttemptAt: NOW,
		},
	});
	return { user, webhook, delivery };
}

const sweep = () => processDueDeliveries({ now: NOW, allowPrivate: true });
const fresh = (id: string) =>
	adminDb.webhookDelivery.findUniqueOrThrow({ where: { id } });
const CANCELED = {
	status: "FAILED",
	nextAttemptAt: null,
	attempts: 0,
	lastError: "protected_account",
};

describe("webhook deliveries queued before protection", () => {
	beforeEach(async () => {
		// The worker takes any due delivery, other files' leftovers included.
		await adminDb.webhookDelivery.deleteMany({});
		vi.clearAllMocks();
	});

	it("P24: cancels them without opening the url or the secret, and sends everyone else's", async () => {
		const [on, off] = [await queued(), await queued()];
		await protect(on.user.id);

		await sweep();

		expect(await fresh(on.delivery.id)).toMatchObject(CANCELED);
		expect(await fresh(off.delivery.id)).toMatchObject({ status: "SUCCEEDED" });
		const opened = vi.mocked(openUrls).mock.calls.flatMap(([ids]) => ids);
		expect(opened).toContain(off.webhook.id);
		expect(opened).not.toContain(on.webhook.id);
		expect(decryptSecret).toHaveBeenCalledTimes(1);
		expect(vi.mocked(sendWebhook).mock.calls.map(([o]) => o.url)).toEqual([
			off.webhook.url,
		]);
		// It says nothing about the receiver, so it does not count against it.
		expect(
			await adminDb.webhook.findUniqueOrThrow({
				where: { id: on.webhook.id },
				omit: { url: true, name: true },
			}),
		).toMatchObject({ enabled: true, consecutiveFailures: 0 });
	});

	it("P24: cancels one whose account turned protection on after it was pulled", async () => {
		const real =
			await vi.importActual<typeof import("./open-urls")>("./open-urls");
		const late = await queued();
		vi.mocked(openUrls).mockImplementationOnce(async (ids) => {
			const urls = await real.openUrls(ids);
			await protect(late.user.id);
			return urls;
		});

		await sweep();

		expect(await fresh(late.delivery.id)).toMatchObject(CANCELED);
		expect(decryptSecret).not.toHaveBeenCalled();
		expect(sendWebhook).not.toHaveBeenCalled();
	});
});
