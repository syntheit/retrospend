/**
 * What a restored server lost, kept on a phone: the app's client, the store of
 * packages/device-sync, the server's own services in the built bundle, and the
 * real vault on Postgres, put back to an earlier state of it.
 */
import { randomUUID } from "node:crypto";
import type { PreviewResult } from "@retrospend/api-contract";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
	accountWithKeys,
	cleanUpVaultTests,
	mobileHeaders,
} from "~/server/api/v1/vault/__tests__/vault-route-support";
import { bundle } from "../../../packages/device-server/build";
import { loadHere } from "../../../packages/device-server/test/phone";
import type { Outcome } from "../../../packages/device-sync/src";
import { seedRates } from "../device-ledger";
import { adminDb } from "../pg-harness";
import { endsWithProtectionOff } from "../protected-accounts";
import { phonesOf } from "./phones";

endsWithProtectionOff();

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));

const ZONE = "America/Argentina/Buenos_Aires";
let device: ReturnType<typeof loadHere>;
beforeAll(async () => {
	device = loadHere(await bundle());
	await seedRates();
}, 120_000);
afterAll(async () => {
	vi.useRealTimers();
	await cleanUpVaultTests();
});

const done = <T>(outcome: Outcome) => {
	expect(outcome).toMatchObject({ ok: true });
	return (outcome as { value: T }).value;
};

/**
 * A person with a budget in ARS and 1,000.00 to assign, whose rules put 50.00
 * of every income into Fun and 30.00 into Trips, on a phone in October.
 */
async function person() {
	vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-10-14T15:00:00Z") });
	const userId = await accountWithKeys();
	await adminDb.user.update({
		where: { id: userId },
		data: {
			homeCurrency: "ARS",
			defaultCurrency: "ARS",
			defaultRateTypes: { ARS: "blue" },
			timeZone: ZONE,
		},
	});
	const headers = await mobileHeaders(userId, 78);
	const phones = phonesOf({ userId, headers, zone: ZONE, bundle: device });
	await phones.protectEmpty();
	type Phone = Awaited<ReturnType<typeof phones.phone>>;
	const one = await phones.phone();
	const { api, store } = one;
	const envelope = (name: string, isDefault = false) => ({
		...{ key: name, name, groupKey: "g", kind: "MONTHLY" as const, isDefault },
	});
	await api.budget.setup({
		style: "EVERY_DOLLAR",
		currency: "ARS",
		startingMoney: "1000",
		groups: [{ key: "g", name: "All", role: null }],
		envelopes: [envelope("Fun"), envelope("Trips"), envelope("Rest", true)],
	} as never);
	const month = () => api.budget.month({});
	const envelopes = (await month())?.groups.flatMap((g) => g.envelopes);
	const idOf = (name: string) =>
		envelopes?.find((e) => e.name === name)?.id as string;
	for (const [name, amount] of [
		["Fun", "50"],
		["Trips", "30"],
	] as const)
		await api.budget.createRule({
			id: randomUUID(),
			name,
			match: { kind: "ANY" },
			action: { kind: "AMOUNT", amount },
			envelopeId: idOf(name),
		} as never);
	await one.sync();
	// A rule runs on what came in after it was made.
	vi.setSystemTime(Date.now() + 60_000);

	/**
	 * What the rules moved and what was taken back of it, by envelope, once the
	 * phone did its own work a minute later (device-account's closing read).
	 */
	const ruled = async ({ api, store }: Phone = one) => {
		vi.setSystemTime(Date.now() + 60_000);
		const at = new Date().toISOString();
		const more = { key: randomUUID(), seed: at, at, input: {} };
		done(
			await store.write({
				job: "close",
				route: ["budget", "verdict"],
				...more,
			}),
		);
		const { items } = await api.budget.history({ limit: 50 });
		const net = { Fun: 0, Trips: 0 };
		for (const { kind, from, to, amount } of items)
			for (const name of ["Fun", "Trips"] as const)
				if (kind === "RULE" || kind === "UNDO") {
					if (to === idOf(name)) net[name] += amount.minor;
					if (from === idOf(name)) net[name] -= amount.minor;
				}
		return net;
	};
	const choices = async () =>
		(await store.issues()).filter((i) => i.kind === "set_aside");
	const titles = async (on = api) =>
		(
			await on.expenses.list({ limit: 50, filter: "range=all" } as never)
		).items.map((i) => i.title);
	return { phones, one, api, store, idOf, ruled, choices, titles };
}

const salary = {
	title: "Salary",
	amount: "900",
	currency: "ARS",
	date: "2026-10-14",
};

describe("an income whose rules moved money", () => {
	type Person = Awaited<ReturnType<typeof person>>;
	it.each<
		[
			name: string,
			more: {
				/** Done to it before the server was restored. */
				before?: (p: Person) => Promise<unknown>;
				/** What is otherwise by the time it is kept. */
				since?: (p: Person) => Promise<unknown>;
				moved: Record<string, number>;
			},
		]
	>([
		["fits as it was", { moved: { Fun: 5_000, Trips: 3_000 } }],
		[
			"goes to an envelope that is archived now",
			{
				since: async ({ api, idOf }) => {
					const id = randomUUID();
					await api.budget.archiveEnvelope({
						id,
						envelopeId: idOf("Fun"),
					} as never);
				},
				moved: { Fun: 0, Trips: 3_000 },
			},
		],
		[
			"was in a month that has closed since",
			{
				since: async () => {
					vi.setSystemTime(new Date("2026-11-03T15:00:00Z"));
				},
				moved: { Fun: 5_000, Trips: 3_000 },
			},
		],
		[
			"was taken back, in a month that has closed since",
			{
				before: async ({ api }) => {
					const { items } = await api.budget.history({ limit: 50 });
					const { batchId } = items.find((i) => i.kind === "RULE") ?? {};
					await api.budget.undoMovement({
						id: randomUUID(),
						target: { batchId },
					} as never);
				},
				since: async () => {
					vi.setSystemTime(new Date("2026-11-03T15:00:00Z"));
				},
				moved: { Fun: 0, Trips: 0 },
			},
		],
	])(
		"%s: it is kept, and each rule moved its money once or not at all",
		async (_name, { before, since, moved }) => {
			const p = await person();
			const { one, api, store } = p;
			const restore = await p.phones.backup();
			await api.income.create(salary as never);
			expect(await p.ruled()).toEqual({ Fun: 5_000, Trips: 3_000 });
			await before?.(p);
			await one.sync();
			await restore();
			await one.sync(null);
			expect(await p.titles()).toEqual([]);
			await since?.(p);

			// The income is one, and what the phone did about it a minute later another.
			const listed = await p.choices();
			expect(listed.length).toBeGreaterThan(0);
			for (const { id, kind } of listed) done(await store.retry(id, kind));
			expect(await p.choices()).toEqual([]);
			expect(await p.titles()).toEqual(["Salary"]);
			expect(await p.ruled()).toEqual(moved);
			await one.sync();
			// The rules run no second time, here or on a phone that comes new to it.
			expect(await p.ruled()).toEqual(moved);
			const two = await p.phones.phone();
			expect(await p.ruled(two)).toEqual(moved);
			expect(await p.titles(two.api)).toEqual(["Salary"]);
			expect(await two.api.budget.month({})).toEqual(
				await api.budget.month({}),
			);
		},
		60_000,
	);
});

it("Keep does what its preview says, and its undo takes that back and lists the choice again", async () => {
	const { phones, one, api, store, choices, titles } = await person();
	const taxi = { title: "Taxi", currency: "ARS", date: "2026-10-14" };
	const spentNow = async () =>
		(await api.figures.read({ ids: "spent" } as never)).figures;
	const restore = await phones.backup();
	await api.expenses.create({ ...taxi, amount: "120" } as never);
	await one.sync();
	const spent = await spentNow();
	await restore();
	await one.sync(1);
	const nothing = await spentNow();
	expect(nothing).not.toEqual(spent);

	const [choice] = await choices();
	const id = choice?.id as string;
	const preview = done<PreviewResult>(await store.preview(id));
	// By hand: 120.00 more spent, and no account moves.
	expect(preview.changes).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				id: "spent",
				delta: { minor: 12_000, currency: "ARS" },
			}),
		]),
	);
	expect(preview.unchanged.map((u) => u.id)).toEqual(
		expect.arrayContaining(["netWorth", "accounts.balance"]),
	);
	expect(await spentNow()).toEqual(nothing);
	expect(await choices()).toEqual([choice]);

	const { undo } = done<{ undo: string }>(await store.retry(id, "set_aside"));
	expect(await spentNow()).toEqual(spent);
	expect(await choices()).toEqual([]);
	done(
		await store.write({
			key: randomUUID(),
			route: ["sync", "undo"],
			input: { token: undo },
			at: new Date().toISOString(),
			seed: "undo",
		}),
	);
	expect(await spentNow()).toEqual(nothing);
	expect(await titles()).toEqual([]);
	expect(await choices()).toHaveLength(1);
}, 60_000);

/** What Keep would say of what this write did, once a restored server lost it. */
async function sheetOf(
	{ phones, one, store, choices }: Awaited<ReturnType<typeof person>>,
	write: () => Promise<unknown>,
) {
	const restore = await phones.backup();
	await write();
	await one.sync();
	await restore();
	await one.sync(1);
	const [choice] = await choices();
	const preview = done<PreviewResult>(
		await store.preview(choice?.id as string),
	);
	const { result } = preview.detail as unknown as {
		result: {
			accounts: { name: string; before: unknown; after: unknown }[];
			envelopes: { name: string; before: unknown; after: unknown }[];
		};
	};
	const lines = (of: (typeof result)["accounts"]) =>
		Object.fromEntries(of.map((r) => [r.name, [r.before, r.after]]));
	return {
		accounts: lines(result.accounts),
		envelopes: lines(result.envelopes),
		stays: preview.unchanged.map((u) => u.id),
		moves: preview.changes.map((c) => c.id),
	};
}
const ars = (minor: number) => ({ minor, currency: "ARS" });

it("the preview of a kept transfer names both accounts, and calls no total of them unchanged", async () => {
	const p = await person();
	const make = async (name: string, balance: string) =>
		(
			await p.api.accounts.create({
				...{ name, type: "CASH", currency: "ARS", balance },
			} as never)
		).result.id;
	const cash = await make("Cash", "100");
	const bank = await make("Bank", "1000");
	await make("Safe", "7");
	await p.one.sync();
	vi.setSystemTime(Date.now() + 60_000);
	const sheet = await sheetOf(p, () =>
		p.api.transfers.create({
			...{ fromAccountId: cash, toAccountId: bank },
			...{ fromAmount: "50", toAmount: "50", date: "2026-10-14" },
		} as never),
	);
	expect(sheet.accounts).toEqual({
		Cash: [ars(10_000), ars(5_000)],
		Bank: [ars(100_000), ars(105_000)],
	});
	expect(sheet.stays).not.toContain("accounts.balance");
	expect(sheet.stays).not.toContain("netWorth");
	expect(sheet.stays).toContain("spent");
}, 60_000);

it("the preview of a kept movement names each envelope that moves, next month's too", async () => {
	const p = await person();
	const { api, idOf } = p;
	const assign = (month: number, amount: string) =>
		api.budget.assign({
			...{ batchId: randomUUID(), month, mode: "add" },
			items: [{ id: randomUUID(), envelopeId: idOf("Fun"), amount }],
		} as never);
	await assign(202610, "300");
	await p.one.sync();
	vi.setSystemTime(Date.now() + 60_000);
	const moved = await sheetOf(p, () =>
		api.budget.move({
			...{ id: randomUUID(), month: 202610, kind: "MOVE", amount: "40" },
			...{ from: idOf("Fun"), to: idOf("Trips") },
		}),
	);
	expect(moved.envelopes).toEqual({
		Fun: [ars(30_000), ars(26_000)],
		Trips: [ars(0), ars(4_000)],
	});
	expect(moved.accounts).toEqual({});
	expect(moved.stays).toContain("netWorth");
	for (const total of ["budget.leftToSpend", "budget.holds"])
		expect(moved.stays).not.toContain(total);
	const [first] = await p.choices();
	await p.store.discard(first?.id as string, "set_aside");
	await p.one.sync();

	vi.setSystemTime(Date.now() + 60_000);
	const later = await sheetOf(p, () => assign(202611, "100"));
	expect(later.envelopes).toEqual({ Fun: [ars(30_000), ars(40_000)] });
	expect(later.moves).toContain("budget.notPlannedYet");
}, 60_000);

it("the undo of a kept move is refused while its envelope no longer has the money, and runs once", async () => {
	const p = await person();
	const { api, store, idOf } = p;
	const month = 202610;
	await api.budget.assign({
		...{ batchId: randomUUID(), month, mode: "add" },
		items: [{ id: randomUUID(), envelopeId: idOf("Fun"), amount: "300" }],
	} as never);
	await p.one.sync();
	vi.setSystemTime(Date.now() + 60_000);
	const move = (from: string, to: string) =>
		api.budget.move({
			...{ id: randomUUID(), month, kind: "MOVE", amount: "40" },
			...{ from: idOf(from), to: idOf(to) },
		});
	await sheetOf(p, () => move("Fun", "Trips"));
	const [choice] = await p.choices();
	const { undo: token } = done<{ undo: string }>(
		await store.retry(choice?.id as string, "set_aside"),
	);
	const undo = () => {
		const at = new Date().toISOString();
		const route = ["sync", "undo"];
		return store.write({
			...{ key: randomUUID(), route, input: { token }, at, seed: at },
		});
	};
	// The 40.00 are on their way back already: Trips holds nothing.
	await move("Trips", "Rest");
	expect(await undo()).toMatchObject({ error: { code: "not_enough_left" } });
	await move("Rest", "Trips");
	done(await undo());
	expect(await undo()).toMatchObject({ error: { code: "undo_not_valid" } });
	expect(await p.choices()).toHaveLength(1);
}, 60_000);
