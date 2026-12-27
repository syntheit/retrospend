/**
 * What is good for one use, used by two at once or a second time: an invite
 * code, a project link and a two-factor code. sign-in-abuse has the same one
 * after the other.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { symmetricDecrypt } from "better-auth/crypto";
import { Client } from "pg";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { POST } from "~/app/api/trpc/[trpc]/route";
import { webOf } from "~/server/api/__tests__/web-route";
import { webCookieFor } from "~/server/api/v1/core/__tests__/harness";
import { auth } from "~/server/better-auth";
import { newCredential } from "~/server/services/auth/credential";
import { holdInvite } from "~/server/services/auth/invite-claim";
import { updateAppSettings } from "~/server/services/settings";
import { authPost, freshIp, madeCredential } from "~/test/credentials";
import { holdLock } from "~/test/locks";
import {
	adminDb,
	createTestUser,
	fixtureDb,
	superUrl,
} from "~/test/pg-harness";
import { closeGates, openGates, overlap } from "./overlap";

vi.setConfig({ testTimeout: 60_000 });

const sent = vi.hoisted(() => ({ cookie: "" }));
vi.mock("next/headers", () => ({
	headers: async () => new Headers({ cookie: sent.cookie }),
	cookies: async () => ({ get: () => undefined, getAll: () => [] }),
}));

beforeAll(async () => {
	// The first account of a server becomes its admin; none of these is it.
	await createTestUser();
	await createTestUser();
});

describe("a project link for one", () => {
	beforeAll(openGates);
	afterAll(closeGates);

	async function linkForOne() {
		const { user: owner } = await createTestUser();
		const project = await fixtureDb.project.create({
			data: { name: "Trip", createdById: owner.id },
		});
		const link = await adminDb.magicLink.create({
			data: { projectId: project.id, createdById: owner.id, maxUses: 1 },
		});
		return { projectId: project.id, linkId: link.id };
	}
	const members = (projectId: string) =>
		adminDb.projectParticipant.count({ where: { projectId } });
	const uses = async (id: string) =>
		(await adminDb.magicLink.findUniqueOrThrow({ where: { id } })).useCount;
	const join = async (id: string, linkId: string) =>
		(await webOf(id)).call("guest.joinWithAccount", { linkId });

	it("lets one of two accounts in, and tells the other what a used link says", async () => {
		const { projectId, linkId } = await linkForOne();
		const [a, b] = [
			(await createTestUser()).user,
			(await createTestUser()).user,
		];
		const r = await overlap(
			"",
			() => join(a.id, linkId),
			() => join(b.id, linkId),
		);
		expect([r.first.status, r.second.status]).toEqual([200, 404]);
		expect(await members(projectId)).toBe(1);
		expect(await uses(linkId)).toBe(1);
	});

	it("takes one account's two clicks for one", async () => {
		const { projectId, linkId } = await linkForOne();
		const { user } = await createTestUser();
		const r = await overlap(
			"",
			() => join(user.id, linkId),
			() => join(user.id, linkId),
		);
		expect([r.first.data, r.second.data]).toEqual([
			{ projectId, alreadyMember: false },
			{ projectId, alreadyMember: true },
		]);
		expect(await uses(linkId)).toBe(1);
	});

	it("lets one of two guests in", async () => {
		const { projectId, linkId } = await linkForOne();
		const register = (name: string) =>
			POST(
				new Request("http://localhost/api/trpc/guest.register", {
					method: "POST",
					headers: { "content-type": "application/json", ...freshIp() },
					body: JSON.stringify({
						json: { linkId, name, email: `${name}@pg-test.invalid` },
					}),
				}) as never,
			);
		const r = await overlap(
			"",
			() => register("ana"),
			() => register("beto"),
		);
		expect([r.first.status, r.second.status]).toEqual([200, 404]);
		expect(await members(projectId)).toBe(1);
		expect(await adminDb.guestSession.count({ where: { projectId } })).toBe(1);
	});
});
