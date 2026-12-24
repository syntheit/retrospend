/**
 * A protected account on two phones, end to end: the app's client
 * (protectedClient), the store of packages/device-sync, the server's handlers
 * in the built bundle over packages/device-db, real sealing, and the real
 * vault routes on Postgres. Only the phone's disk is a map in memory.
 */
import { randomBytes, randomUUID } from "node:crypto";
import {
	createRetrospendClient,
	type RetrospendClient,
} from "@retrospend/api-client";
import {
	SEALED_TABLES,
	type SealedTable,
} from "@retrospend/api-contract/protection-inventory";
import { rowIdKey, setSumKey } from "@retrospend/crypto";
import { createWebPrimitives } from "@retrospend/crypto/web";
import { fullRow } from "@retrospend/device-db";
import { dayKey } from "@retrospend/domain/time-zone";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { handleV1Request } from "~/server/api/v1/handler";
import {
	accountWithKeys,
	cleanUpVaultTests,
	mobileHeaders,
} from "~/server/api/v1/vault/__tests__/vault-route-support";
import { bundle } from "../../../packages/device-server/build";
import { protectedClient } from "../../../packages/device-server/src";
import { loadHere } from "../../../packages/device-server/test/phone";
import {
	type FullRow,
	type Host,
	type Keys,
	memoryStore,
	openProtectedStore,
	uploadAll,
} from "../../../packages/device-sync/src";
import { seedRates } from "../device-ledger";
import { adminDb, createTestUser } from "../pg-harness";

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));

const ZONE = "America/Argentina/Buenos_Aires";
/** Today where the person is, so that a preview moves this month's figures. */
const DAY = dayKey(new Date(), ZONE);
const p = await createWebPrimitives();
const accountKey = new Uint8Array(randomBytes(32));
const idKey = rowIdKey(p, accountKey);
const sumKey = setSumKey(p, accountKey);

let code: string;
let userId: string;
let headers: Record<string, string>;
/** Someone with no protection. */
let bob: string;
/** Every request any phone made. */
const sent: string[] = [];
/** What was in them, the vault's aside. */
const bodies: string[] = [];

/** The next answer to this route is lost on the way back. */
let lose: string | null = null;
const remote = () =>
	createRetrospendClient({
		baseUrl: "http://localhost:1997",
		authHeaders: () => headers,
		fetch: async (input, init) => {
			const request = new Request(input, init);
			const route = `${request.method} ${new URL(request.url).pathname}`;
			sent.push(route);
			if (request.method !== "GET" && !route.includes("/vault/"))
				bodies.push(await request.clone().text());
			const answer = await handleV1Request(request);
			if (route !== lose) return answer;
			lose = null;
			throw new TypeError("Network request failed");
		},
	});

/** The key the vault fixtures give the account (vault-test-support.ts). */
function keysOf(): Keys {
	const keyId = new Uint8Array(16).fill(7);
	const key = new Uint8Array(32).fill(9);
	return {
		sealWith: { keyId, key },
		find: (id) => (id.every((b, i) => b === keyId[i]) ? key : undefined),
		idKey,
		sumKey,
		userId,
	};
}

const newDisk = () => ({ actions: memoryStore(), cache: memoryStore() });

/** The feed holds a write back while an older transaction is open anywhere on the server, another run's too. */
const feedCaughtUp = () =>
	vi.waitFor(
		async () => {
			const [row] = await adminDb.$queryRaw<{ held: bigint }[]>`
				SELECT count(*) AS held FROM "vault_record"
				WHERE "userId" = ${userId}
				  AND "txid" >= pg_snapshot_xmin(pg_current_snapshot())`;
			expect(Number(row?.held)).toBe(0);
		},
		{ timeout: 20_000, interval: 50 },
	);

/** A phone, opened on what its disk holds and synced. */
async function phone(disk = newDisk()) {
	const device = loadHere(code);
	const api = remote();
	const warned: string[] = [];
	const host: Host = {
		vault: {
			changes: (q) => api.vault.changes(q),
			writes: (w) => api.vault.writes(w),
		},
		keys: keysOf,
		crypto: p,
		...disk,
		rows: {
			shared: async () =>
				(await api.sync.sharedRows()).rows as unknown as FullRow[],
			rates: async (since) =>
				(
					await adminDb.exchangeRate.findMany({
						where: since ? { updatedAt: { gt: new Date(since) } } : {},
					})
				).map((rate) => fullRow("ExchangeRate", rate)),
		},
		handlers: device.handlers,
		newDb: device.createDeviceDb,
		timeZone: () => ZONE,
		now: () => Date.now(),
		sleep: (ms) => new Promise((done) => setTimeout(done, Math.min(ms, 50))),
		warn: (what, detail) => void warned.push(`${what}: ${detail}`),
	};
	if (!(await adminDb.vaultRecord.count({ where: { userId } })))
		await uploadAll(host, []);
	const store = await openProtectedStore(host);
	const client: RetrospendClient = protectedClient(api, store, {
		key: () => randomUUID(),
		seed: async () => randomBytes(32).toString("base64url"),
		now: () => new Date(),
	});
	/** "syncing" is an honest answer while the feed is held back; asked again until it is whole. */
	const sync = () =>
		vi.waitFor(
			async () => {
				await feedCaughtUp();
				expect({ ...(await store.sync()), warned }).toMatchObject({
					status: "ok",
					issues: 0,
					warned: [],
				});
			},
			{ timeout: 30_000, interval: 50 },
		);
	await sync();
	return { api: client, sync, store, disk };
}

/** Rows of the account in every table protection empties. */
async function plainRows(): Promise<Record<string, number>> {
	const where = {
		user: { userId },
		creator: { createdById: userId },
		book: { book: { createdById: userId } },
	};
	const found: Record<string, number> = {};
	for (const [model, spec] of Object.entries<SealedTable>(SEALED_TABLES)) {
		const table = (
			adminDb as unknown as Record<
				string,
				{ count(args: object): Promise<number> }
			>
		)[(model[0] as string).toLowerCase() + model.slice(1)];
		const rows = await table?.count({ where: where[spec.owner] });
		if (rows !== 0) found[model] = rows ?? -1;
	}
	return found;
}

beforeAll(async () => {
	code = await bundle();
	await seedRates();
	userId = await accountWithKeys();
	await adminDb.user.update({
		where: { id: userId },
		data: {
			homeCurrency: "ARS",
			defaultCurrency: "ARS",
			timeZone: ZONE,
			protectionState: "ON",
		},
	});
	headers = await mobileHeaders(userId, 77);
	bob = (await createTestUser()).user.id;
}, 120_000);
afterAll(cleanUpVaultTests);

describe("a protected account on two phones", () => {
	it("creates, previews, edits, undoes and lists on one phone, shows it on the other, and leaves no personal row or request on the server", async () => {
		const one = await phone();
		const food = await one.api.categories.create({
			name: "Secret bakery",
			color: "emerald",
		});
		const categoryId = food.id;
		await one.api.accounts.create({
			name: "Secret stash",
			type: "CASH",
			currency: "ARS",
			balance: "1000",
		} as never);

		const bread = {
			title: "Secret bread",
			amount: "1500.5",
			currency: "ARS",
			date: DAY,
			categoryId,
		};
		const all = { limit: 50, filter: "range=all" } as const;
		const preview = await one.api.expenses.previewCreate(bread);
		expect(preview.changes.length).toBeGreaterThan(0);
		expect((await one.api.expenses.list(all)).items).toEqual([]);

		const made = await one.api.expenses.create(bread);
		const { id } = made.expense;
		const edited = await one.api.expenses.update({
			...bread,
			id,
			amount: "2000",
		} as never);
		const wrong = await one.api.expenses.create({
			...bread,
			title: "Secret mistake",
		});
		await one.api.expenses.undo({ token: wrong.undo as string });

		const onOne = await one.api.expenses.list(all);
		expect(onOne.items).toMatchObject([
			{ id, title: "Secret bread", amount: { minor: 200000, currency: "ARS" } },
		]);
		await one.sync();

		const two = await phone();
		expect(await two.api.expenses.list(all)).toEqual(onOne);
		expect(await two.api.accounts.list({})).toEqual(
			await one.api.accounts.list({}),
		);
		expect(await two.api.figures.glance()).toEqual(
			await one.api.figures.glance(),
		);

		// Back the other way: an undo of the first phone's edit is an edit here.
		await two.api.expenses.update({ ...bread, id, amount: "1750" } as never);
		await two.sync();
		await one.sync();
		expect(await one.api.expenses.list(all)).toEqual(
			await two.api.expenses.list(all),
		);
		expect((await one.api.expenses.list(all)).items[0]?.amount.minor).toBe(
			175000,
		);
		expect(edited.expense.id).toBe(id);

		expect(await plainRows()).toEqual({});
		expect([...new Set(sent)].sort()).toEqual([
			"GET /api/v1/sync/shared-rows",
			"GET /api/v1/vault/changes",
			"POST /api/v1/vault/writes",
		]);
		const records = await adminDb.vaultRecord.findMany({ where: { userId } });
		expect(records.length).toBeGreaterThan(3);
		const kept = await adminDb.idempotencyKey.findMany({ where: { userId } });
		const events = await adminDb.apiEvent.findMany({
			where: { actorUserId: userId },
		});
		const bytes = records
			.map((r) => Buffer.from(r.ciphertext ?? []).toString("latin1"))
			.join();
		const text = JSON.stringify([kept, events], (_key, v) =>
			typeof v === "bigint" ? v.toString() : v,
		);
		expect(bytes + text).not.toContain("Secret");
	}, 60_000);

	it("sets up a budget, assigns, undoes and reads the month the same on both phones", async () => {
		const one = await phone();
		const envelope = (key: string, name: string, isDefault = false) => ({
			key,
			name,
			groupKey: "g",
			kind: "MONTHLY" as const,
			isDefault,
		});
		await one.api.budget.setup({
			style: "EVERY_DOLLAR",
			currency: "ARS",
			startingMoney: "100000",
			groups: [{ key: "g", name: "Secret needs", role: null }],
			envelopes: [
				envelope("a", "Secret food"),
				envelope("b", "Everything else", true),
			],
		} as never);
		const month = () => one.api.budget.month({});
		const before = await month();
		const food = JSON.stringify(before).match(
			/"id":"([^"]+)"[^{}]*"name":"Secret food"/,
		)?.[1];
		expect(food).toBeTruthy();
		const assign = (amount: string) =>
			one.api.budget.assign({
				batchId: randomUUID(),
				month: before?.month.key,
				mode: "add",
				items: [{ id: randomUUID(), envelopeId: food, amount }],
			} as never);
		await assign("300");
		const assigned = await month();
		expect(assigned).not.toEqual(before);
		const more = await assign("50");
		await one.api.budget.undo({ token: more.undo as string });
		expect(await month()).toEqual(assigned);

		await one.sync();
		const two = await phone();
		expect(await two.api.budget.month({})).toEqual(assigned);
		expect(await plainRows()).toEqual({});
	}, 60_000);

	it("shares costs with someone who has no protection: own share, category, budget and a forgive, the same on both phones", async () => {
		const one = await phone();
		const { api } = one;
		bodies.length = 0;
		const me = { type: "user" as const, id: userId };
		const him = { type: "user" as const, id: bob };
		const month = async (on = api) => (await on.budget.month({})) as object;
		const catalog = await api.categories.list({});
		const categoryId = catalog.items.find(
			(c) => c.name === "Secret bakery",
		)?.id;
		const foodId = JSON.stringify(await month()).match(
			/"id":"([^"]+)"[^{}]*"name":"Secret food"/,
		)?.[1];
		if (!categoryId || !foodId) throw new Error("The first test makes these");
		await api.budget.updateEnvelope({
			id: randomUUID(),
			envelopeId: foodId,
			categoryIds: [categoryId],
		});
		const spent = async () => (await api.figures.glance()).spent.value?.minor;
		const before = (await spent()) ?? 0;

		// 3,000 in two: 1,500 each, and he owes me 1,500.
		const dinner = await api["shared-expenses"].create({
			amount: "3000",
			currency: "ARS",
			description: "Dinner",
			date: DAY,
			paidBy: me,
			splitWith: [me, him],
			splitMode: "EQUAL",
			categoryId,
		});
		expect(await spent()).toBe(before + 150_000);
		expect(
			(await api["shared-expenses"].get({ id: dinner.id })).category,
		).toMatchObject({ id: categoryId, name: "Secret bakery" });
		const listed = await api.expenses.list({ limit: 50 });
		expect(listed.items.find((i) => i.entityId === dinner.id)).toMatchObject({
			category: { name: "Secret bakery" },
			amount: { minor: 300_000, currency: "ARS" },
			share: { minor: 150_000, currency: "ARS" },
		});
		expect(foodSpent(await month(), foodId)).toBe(150_000 + 175_000);

		// His expense, 1,000 in two, filed under my own category.
		const taxi = await adminDb.sharedTransaction.create({
			data: {
				description: "Taxi",
				amount: "1000",
				currency: "ARS",
				date: new Date(`${DAY}T12:00:00Z`),
				paidByType: "user",
				paidById: bob,
				createdByType: "user",
				createdById: bob,
				splitMode: "EQUAL",
				splitParticipants: {
					create: [me, him].map((p) => ({
						participantType: p.type,
						participantId: p.id,
						shareAmount: "500",
						verificationStatus: "ACCEPTED" as const,
					})),
				},
			},
		});
		await one.sync();
		await api.budget.setShareCategory({
			transactionId: taxi.id,
			categoryId,
		});
		expect(foodSpent(await month(), foodId)).toBe(150_000 + 175_000 + 50_000);

		// I let 200 of it go, charged to food. The preview says so before, with the
		// envelope only this phone knows: ARS 200.00 more spent there, and 200.00
		// less owed to me, which the server measures.
		const paymentId = randomUUID();
		const letGo = {
			id: paymentId,
			participant: him,
			currency: "ARS",
			amount: "200",
			envelopeId: foodId,
		};
		const dry = await api.budget.previewForgive(letGo);
		const moved = (id: string) => dry.changes.find((c) => c.id === id);
		expect(moved("envelope.left")?.delta).toEqual({
			minor: -20_000,
			currency: "ARS",
		});
		expect(moved("owed.owedToYou")?.delta.minor).toBe(-20_000);
		expect(dry.changes.filter((c) => c.id === "owed.owedToYou")).toHaveLength(
			1,
		);
		const leftAfter = moved("envelope.left")?.figureAfter;
		// The answer is lost and the app dies.
		lose = "POST /api/v1/budget/forgive";
		await expect(api.budget.forgive(letGo)).rejects.toThrow(
			"Network request failed",
		);
		expect(
			await adminDb.settlement.count({ where: { paymentGroupId: paymentId } }),
		).toBeGreaterThan(0);
		const again = await phone(one.disk);
		await vi.waitFor(async () =>
			expect(foodSpent(await month(again.api), foodId)).toBe(
				150_000 + 175_000 + 50_000 + 20_000,
			),
		);
		await again.sync();
		expect([foodLeft(await month(again.api), foodId)]).toEqual(leftAfter);

		const two = await phone();
		expect(await month(two.api)).toEqual(await month(again.api));
		expect(await two.api.figures.glance()).toEqual(
			await again.api.figures.glance(),
		);

		// The server holds the shared rows, and none of my links on them.
		const rows = {
			expense: await adminDb.sharedTransaction.findUniqueOrThrow({
				where: { id: dinner.id },
				include: { splitParticipants: true },
			}),
			taxi: await adminDb.splitParticipant.findMany({
				where: { transactionId: taxi.id },
			}),
			forgive: await adminDb.settlement.findMany({
				where: { paymentGroupId: paymentId },
			}),
		};
		expect(rows.forgive.length).toBeGreaterThan(0);
		for (const id of [categoryId, foodId]) {
			expect(JSON.stringify(rows)).not.toContain(id);
			expect(bodies.join()).not.toContain(id);
		}
		expect(await plainRows()).toEqual({});
	}, 60_000);

	it("leaves a project out of the reports on both phones, and tells the server nothing", async () => {
		const one = await phone();
		const project = await adminDb.project.create({
			data: {
				name: "Trip",
				createdById: userId,
				participants: {
					create: { participantType: "user", participantId: userId },
				},
			},
		});
		await one.sync();
		sent.length = 0;
		await one.api.projects.setAnalyticsExclusion({
			id: project.id,
			exclude: true,
		});
		expect(sent).toEqual([]);
		expect(
			(await one.api.projects.get({ id: project.id })).excludeFromAnalytics,
		).toBe(true);
		await one.sync();
		const two = await phone();
		expect(
			(await two.api.projects.get({ id: project.id })).excludeFromAnalytics,
		).toBe(true);
		const member = await adminDb.projectParticipant.findFirstOrThrow({
			where: { projectId: project.id },
		});
		expect(member.excludeFromAnalytics).toBe(false);
	}, 60_000);

	it("runs income rules: once however many phones apply one, and once by itself for money in", async () => {
		const [one, two] = [await phone(), await phone()];
		sent.length = 0;
		const food = async (on: RetrospendClient) => {
			const month = JSON.parse(JSON.stringify(await on.budget.month({})));
			const all = month.groups.flatMap(
				(g: { envelopes: object[] }) => g.envelopes,
			) as { id: string; name: string; assigned: { minor: number } }[];
			const found = all.find((e) => e.name === "Secret food");
			if (!found) throw new Error("The first test makes it");
			return found;
		};
		const { id: envelopeId, assigned } = await food(one.api);
		const was = assigned.minor;
		const assignedOn = async (on: typeof one) =>
			(await food(on.api)).assigned.minor - was;
		const income = (title: string) => ({
			id: randomUUID(),
			title,
			amount: "1000",
			currency: "ARS",
			date: DAY,
		});
		const syncAll = async () => {
			for (const each of [one, two, one]) await each.sync();
		};

		// Money in from before the rule waits to be asked. 10% of 1,000 is 100.
		await one.api.income.create(income("Secret salary"));
		const ruleId = randomUUID();
		await one.api.budget.createRule({
			id: ruleId,
			name: "Secret tenth",
			match: { kind: "ANY" },
			action: { kind: "PERCENT", basisPoints: 1000 },
			envelopeId,
		});
		await syncAll();
		expect((await two.api.budget.rules()).map((r) => r.name)).toEqual([
			"Secret tenth",
		]);
		expect(await assignedOn(two)).toBe(0);

		// Both apply it before either has heard of the other.
		for (const each of [one, two]) {
			await each.api.budget.applyRule({ batchId: randomUUID(), ruleId });
			expect(await assignedOn(each)).toBe(10_000);
		}
		await syncAll();
		for (const each of [one, two]) expect(await assignedOn(each)).toBe(10_000);

		// New money in: the job that reads the verdict runs the rule, on both phones.
		await one.api.income.create(income("Secret bonus"));
		await syncAll();
		for (const { store } of [one, two])
			expect(
				await store.write({
					key: randomUUID(),
					route: ["budget", "verdict"],
					input: {},
					at: new Date().toISOString(),
					seed: randomBytes(32).toString("base64url"),
					job: "close",
				}),
			).toMatchObject({ ok: true });
		await syncAll();
		// Stored, not worked out at each read: it stays when the rule is gone.
		const three = await phone();
		await three.api.budget.archiveRule({ id: ruleId });
		for (const each of [one, two, three])
			expect(await assignedOn(each)).toBe(20_000);

		expect(sent.filter((r) => /budget|income/.test(r))).toEqual([]);
		expect(await plainRows()).toEqual({});
	}, 60_000);
});

type Envelope = {
	id: string;
	spent?: { minor: number };
	left?: { minor: number; currency: string };
};
const envelopeIn = (month: object, id: string | undefined) =>
	(
		JSON.parse(JSON.stringify(month)).groups.flatMap(
			(g: { envelopes: object[] }) => g.envelopes,
		) as Envelope[]
	).find((e) => e.id === id);
/** What the month counts as spent in an envelope, in minor units. */
const foodSpent = (month: object, id: string | undefined) =>
	envelopeIn(month, id)?.spent?.minor;
const foodLeft = (month: object, id: string | undefined) =>
	envelopeIn(month, id)?.left;
