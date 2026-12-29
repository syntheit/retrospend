/**
 * A protected account on two phones, end to end: the app's client
 * (protectedClient), the store of packages/device-sync, the server's handlers
 * in the built bundle over packages/device-db, real sealing, and the real
 * vault routes on Postgres. Only the phone's disk is a map in memory.
 */
import { randomBytes, randomUUID } from "node:crypto";
import type { RetrospendClient } from "@retrospend/api-client";
import type { PreviewResult } from "@retrospend/api-contract";
import {
	SEALED_TABLES,
	type SealedTable,
} from "@retrospend/api-contract/protection-inventory";
import { dayKey } from "@retrospend/domain/time-zone";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
	accountWithKeys,
	cleanUpVaultTests,
	mobileHeaders,
} from "~/server/api/v1/vault/__tests__/vault-route-support";
import { bundle } from "../../../packages/device-server/build";
import { loadHere } from "../../../packages/device-server/test/phone";
import { seedRates } from "../device-ledger";
import { adminDb, createTestUser } from "../pg-harness";
import { endsWithProtectionOff } from "../protected-accounts";
import { phonesOf } from "./phones";

endsWithProtectionOff();

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));

const ZONE = "America/Argentina/Buenos_Aires";
/** Today where the person is, so that a preview moves this month's figures. */
const DAY = dayKey(new Date(), ZONE);
let userId: string;
/** Someone with no protection. */
let bob: string;
let phones: ReturnType<typeof phonesOf>;
const phone: ReturnType<typeof phonesOf>["phone"] = (...args) =>
	phones.phone(...args);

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
	const device = loadHere(await bundle());
	await seedRates();
	userId = await accountWithKeys();
	await adminDb.user.update({
		where: { id: userId },
		data: {
			homeCurrency: "ARS",
			defaultCurrency: "ARS",
			defaultRateTypes: { ARS: "blue" },
			timeZone: ZONE,
		},
	});
	phones = phonesOf({
		userId,
		headers: await mobileHeaders(userId, 77),
		zone: ZONE,
		bundle: device,
	});
	await phones.protectEmpty();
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
		expect([...new Set(phones.net.sent)].sort()).toEqual([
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
		// A new budget values other currencies at the first favorite rate's type.
		const blue = await adminDb.exchangeRate.findFirstOrThrow({
			where: { currency: "ARS", type: "blue" },
			orderBy: { date: "desc" },
		});
		await one.api.settings.addFavoriteRate({
			exchangeRateId: blue.id,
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
		phones.net.bodies.length = 0;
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
		// With no envelope picked it is Everything else, and the preview says that one's Left.
		const restId = (await api.budget.month({}))?.book.defaultEnvelopeId;
		expect(restId).not.toBe(foodId);
		const restLeft = foodLeft(await month(api), restId);
		const other = await api.budget.previewForgive({
			...letGo,
			id: randomUUID(),
			envelopeId: null,
		});
		expect(other.changes.find((c) => c.id === "envelope.left")).toMatchObject({
			before: restLeft,
			delta: { minor: -20_000, currency: "ARS" },
		});
		expect(other.unavailable).toEqual([]);
		const leftAfter = moved("envelope.left")?.figureAfter;
		// The answer is lost and the app dies.
		phones.net.lose = "POST /api/v1/budget/forgive";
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
			expect(phones.net.bodies.join()).not.toContain(id);
		}
		expect(await plainRows()).toEqual({});
	}, 60_000);

	it("says before a shared expense is saved or edited what it will change here, and that is what it changes on both phones", async () => {
		const one = await phone();
		const { api } = one;
		const me = { type: "user" as const, id: userId };
		const him = { type: "user" as const, id: bob };
		const categoryId = (await api.categories.list({})).items.find(
			(c) => c.name === "Secret bakery",
		)?.id;
		const dinner = (amount: string) => ({
			id: randomUUID(),
			amount,
			currency: "USD",
			description: "Dinner abroad",
			date: DAY,
			paidBy: me,
			splitWith: [me, him],
			splitMode: "EQUAL" as const,
			categoryId,
		});
		const shared = (on: RetrospendClient) => on["shared-expenses"];

		// By hand: USD 30.00 in two is 15.00 each, at blue 1 USD = 1,500 ARS that is
		// ARS 22,500.00: what I spent, what he owes me, and what the budget holds
		// for him and has less to plan with.
		const first = dinner("30");
		const dry = await shared(api).previewCreate(first);
		expect(deltas(dry)).toMatchObject({
			"spent USD": 1_500,
			"glance.spent ARS": 2_250_000,
			"owed.owedToYou ARS": 2_250_000,
			"budget.heldForOthers ARS": 2_250_000,
			"budget.notPlannedYet ARS": -2_250_000,
		});
		expect(dry.detail).toMatchObject({
			kind: "sharedExpense.create",
			shares: [{ you: true }, { you: false }],
		});
		phones.net.bodies.length = 0;
		await shared(api).create(first);
		// The dry run of a next one starts where the first one said it would end.
		const next = await shared(api).previewCreate(dinner("30"));
		expect(figuresOf(next, "before")).toEqual(figuresOf(dry, "after"));

		// USD 40.00 now: 20.00 each, ARS 7,500.00 more.
		const edit = { ...first, amount: "40" };
		const dryEdit = await shared(api).previewUpdate(edit);
		expect(deltas(dryEdit)).toMatchObject({
			"glance.spent ARS": 750_000,
			"owed.owedToYou ARS": 750_000,
			"budget.heldForOthers ARS": 750_000,
		});
		expect(figuresOf(dryEdit, "before")).toEqual(figuresOf(dry, "after"));
		await shared(api).update(edit);
		const again = { ...edit, amount: "50" };
		expect(figuresOf(await shared(api).previewUpdate(again), "before")).toEqual(
			figuresOf(dryEdit, "after"),
		);

		await one.sync();
		const two = await phone();
		expect(
			figuresOf(await shared(two.api).previewUpdate(again), "before"),
		).toEqual(figuresOf(dryEdit, "after"));
		expect(phones.net.bodies.join()).not.toContain(categoryId);
		expect(await plainRows()).toEqual({});
	}, 60_000);

	/** A cost of mine in two with Bob, as the server's row alone: no phone has heard of it. */
	const costOnServer = (over: object = {}) =>
		adminDb.sharedTransaction.create({
			data: {
				description: "Bus",
				amount: "200",
				currency: "ARS",
				date: new Date(`${DAY}T12:00:00Z`),
				paidByType: "user",
				paidById: userId,
				createdByType: "user",
				createdById: userId,
				splitMode: "EQUAL",
				splitParticipants: { create: halves("100") },
				...over,
			},
		});
	const halves = (shareAmount: string) =>
		[userId, bob].map((participantId) => ({
			participantType: "user" as const,
			participantId,
			shareAmount,
			verificationStatus: "ACCEPTED" as const,
		}));
	const bus = (over: object = {}) => {
		const people = [userId, bob].map((id) => ({ type: "user" as const, id }));
		return {
			amount: "300",
			currency: "ARS",
			description: "Bus",
			date: DAY,
			paidBy: people[0] as { type: "user"; id: string },
			splitWith: people,
			splitMode: "EQUAL" as const,
			...over,
		};
	};

	it("previews with a person, and an edit of an expense, this phone has not heard of yet", async () => {
		const one = await phone();
		const carl = (await createTestUser()).user.id;
		const lunch = await one.api["shared-expenses"].previewCreate({
			amount: "100",
			currency: "ARS",
			description: "Lunch",
			date: DAY,
			paidBy: { type: "user", id: userId },
			splitWith: [userId, carl].map((id) => ({ type: "user" as const, id })),
			splitMode: "EQUAL",
		});
		expect(deltas(lunch)).toMatchObject({ "spent ARS": 5_000 });
		// The name is the server's to give.
		expect(lunch.detail).toMatchObject({
			shares: [{ you: true }, { name: `Test ${carl.slice(0, 8)}` }],
		});
		const { id } = await costOnServer();
		const dry = await one.api["shared-expenses"].previewUpdate({
			...bus(),
			id,
		});
		expect(deltas(dry)).toMatchObject({
			"spent ARS": 5_000,
			"owed.owedToYou ARS": 5_000,
		});
	}, 60_000);

	it("previews what the server allows by now, though this phone last heard that it was refused", async () => {
		const project = await adminDb.project.create({
			data: {
				name: "Trip",
				createdById: bob,
				participants: {
					create: [
						{
							participantType: "user",
							participantId: bob,
							role: "ORGANIZER",
						},
						{
							participantType: "user",
							participantId: userId,
							role: "VIEWER",
						},
					],
				},
			},
		});
		const { id } = await costOnServer({ isLocked: true });
		const { api } = await phone();
		const shared = api["shared-expenses"];
		const add = bus({ projectId: project.id });
		const edit = { ...bus(), id };
		// Both refuse, and say why.
		await expect(shared.previewCreate(add)).rejects.toMatchObject({
			status: 403,
		});
		await expect(shared.previewUpdate(edit)).rejects.toMatchObject({
			status: 403,
		});

		await adminDb.projectParticipant.updateMany({
			where: { projectId: project.id, participantId: userId },
			data: { role: "EDITOR" },
		});
		expect(deltas(await shared.previewCreate(add))).toMatchObject({
			"spent ARS": 15_000,
			"owed.owedToYou ARS": 15_000,
		});
		await adminDb.sharedTransaction.update({
			where: { id },
			data: { isLocked: false },
		});
		expect(deltas(await shared.previewUpdate(edit))).toMatchObject({
			"spent ARS": 5_000,
			"owed.owedToYou ARS": 5_000,
		});
	}, 60_000);

	it("previews an edit that takes me off a cost whose share I filed, and leaves nothing of it here", async () => {
		const { id } = await costOnServer();
		const { api, sync } = await phone();
		await sync();
		const [category] = (await api.categories.list({})).items;
		await api.budget.setShareCategory({
			transactionId: id,
			categoryId: category?.id as string,
		});
		const him = { type: "user" as const, id: bob };
		const without = { ...bus({ paidBy: him, splitWith: [him] }), id };
		// By hand: half of 200.00 was mine, and he owed me his half.
		for (let time = 0; time < 2; time++)
			expect(
				deltas(await api["shared-expenses"].previewUpdate(without)),
			).toMatchObject({ "spent ARS": -10_000, "owed.owedToYou ARS": -10_000 });
	}, 60_000);

	it("previews an edit of a cost in a project that I paid and somebody else wrote down", async () => {
		const member = (participantId: string) => ({
			participantType: "user" as const,
			participantId,
			role: "EDITOR" as const,
		});
		const project = await adminDb.project.create({
			data: {
				name: "House",
				createdById: bob,
				participants: { create: [member(bob), member(userId)] },
			},
		});
		const { id } = await costOnServer({
			createdById: bob,
			projectId: project.id,
		});
		const { api } = await phone();
		// 200.00 to 300.00, in two.
		expect(
			deltas(
				await api["shared-expenses"].previewUpdate({
					...bus({ projectId: project.id }),
					id,
				}),
			),
		).toMatchObject({ "spent ARS": 5_000, "owed.owedToYou ARS": 5_000 });
	}, 60_000);

	it("previews an edit from the amounts and the day the server has, when somebody else changed the expense", async () => {
		const { id } = await costOnServer();
		const { api, sync } = await phone();
		const shared = api["shared-expenses"];
		const edit = { ...bus({ amount: "42" }), id };
		const shareRows = () =>
			phones.net.sent.filter((r) => r.endsWith("/sync/shared-rows")).length;
		// In step, also for a cost this phone filed under a category of its own:
		// nothing is asked of the server for a preview.
		const [category] = (await api.categories.list({})).items;
		const filed = {
			...bus({ amount: "10", categoryId: category?.id }),
			id: randomUUID(),
		};
		await shared.create(filed);
		await sync();
		const asked = shareRows();
		await shared.previewUpdate({ ...filed, amount: "20" });
		await shared.previewUpdate({ ...filed, amount: "30" });
		expect(shareRows()).toBe(asked);
		// 100.00 to 21.00.
		expect(deltas(await shared.previewUpdate(edit))).toMatchObject({
			"spent ARS": -7_900,
			"owed.owedToYou ARS": -7_900,
		});
		expect(shareRows()).toBe(asked);

		// He makes it 300.00: 150.00 to 21.00, what I spent and what he owes alike.
		await adminDb.sharedTransaction.update({
			where: { id },
			data: {
				amount: "300",
				splitParticipants: {
					updateMany: { where: {}, data: { shareAmount: "150" } },
				},
			},
		});
		expect(deltas(await shared.previewUpdate(edit))).toMatchObject({
			"spent ARS": -12_900,
			"glance.spent ARS": -12_900,
			"owed.owedToYou ARS": -12_900,
		});
		// He moves it a year back, the amounts as they were: all of the 21.00 is new
		// in this month.
		await adminDb.sharedTransaction.update({
			where: { id },
			data: {
				date: new Date(`${Number(DAY.slice(0, 4)) - 1}-01-15T12:00:00Z`),
			},
		});
		expect(deltas(await shared.previewUpdate(edit))).toMatchObject({
			"glance.spent ARS": 2_100,
			"owed.owedToYou ARS": -12_900,
		});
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
		phones.net.sent.length = 0;
		await one.api.projects.setAnalyticsExclusion({
			id: project.id,
			exclude: true,
		});
		expect(phones.net.sent).toEqual([]);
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
		phones.net.sent.length = 0;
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

		expect(phones.net.sent.filter((r) => /budget|income/.test(r))).toEqual([]);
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

/** What a preview says moves, by figure and currency, in minor units. */
const deltas = (preview: PreviewResult) =>
	Object.fromEntries(
		preview.changes.map((c) => [`${c.id} ${c.currency}`, c.delta.minor]),
	);
/** Every figure of a preview on one side of the write; a currency with nothing is left out. */
const figuresOf = (preview: PreviewResult, side: "before" | "after") =>
	Object.fromEntries(
		[
			...preview.changes.map((c) => [
				`${c.id} ${c.currency}`,
				c[side]?.minor ?? 0,
			]),
			...preview.unchanged.flatMap((u) =>
				u.lines.map((l) => [`${u.id} ${l.currency}`, l.minor]),
			),
		]
			.filter(([, minor]) => minor !== 0)
			.sort(([a], [b]) => (String(a) < String(b) ? -1 : 1)),
	);
