/**
 * Another phone turned protection off without an upload this one had confirmed,
 * over the real routes and an account with a row in every sealed table: this
 * phone's rows only go once what the server lacks of them is set aside
 * (packages/device-account, end-period.ts). X6 and D of
 * docs/roadmap/plan-content-binding.md.
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
	type EndResult,
	endPeriod,
	goOnInNewVault,
} from "../../../packages/device-account/src/end-period";
import {
	dropAllButRefused,
	openSendOn,
} from "../../../packages/device-account/src/send-on";
import { protectedClient } from "../../../packages/device-server/src";
import type { Issue } from "../../../packages/device-sync/src";
import { adminDb, openTransactionsEnded } from "../pg-harness";
import { openPhone, stamps, timed } from "./phone-kit";
import { on, stateOf, switchSuite } from "./protection-switch-support";

switchSuite();

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined, getAll: () => [] }),
}));
vi.mock("~/env", async (importOriginal) => {
	const actual = await importOriginal<typeof import("~/env")>();
	return {
		...actual,
		env: new Proxy(actual.env, {
			get: (target, key) =>
				key === "ADVANCED_PROTECTION_ENABLED" ? true : Reflect.get(target, key),
		}),
	};
});
vi.setConfig({ testTimeout: 240_000, hookTimeout: 240_000 });

const YES = { without: true } as const;
type World = Awaited<ReturnType<typeof on>>;
type Phone = Awaited<ReturnType<typeof openPhone>>;

/** The vault as it is; the answer puts it back. `isTold`: the feed says that the server was restored. */
async function backup(userId: string) {
	const records = await adminDb.vaultRecord.findMany({ where: { userId } });
	return async ({ isTold }: { isTold: boolean }) => {
		await adminDb.vaultRecord.deleteMany({ where: { userId } });
		// Through the insert's own defaults: each gets its place in the feed anew.
		for (const { id, collectionId, entity, version, ciphertext } of records)
			await adminDb.$executeRaw`
				INSERT INTO "vault_record" ("userId", "id", "collectionId", "entity", "version", "ciphertext")
				VALUES (${userId}, ${id}, ${collectionId}, ${entity}, ${version}, ${Buffer.from(ciphertext ?? [])}::bytea)`;
		if (isTold)
			await adminDb.$executeRaw`
				UPDATE "protection_key_set" SET "createdAt" = "createdAt" + interval '1 second'
				WHERE "userId" = ${userId}`;
		await openTransactionsEnded();
	};
}
const clientOf = (w: World, phone: Phone) =>
	protectedClient(w.input.api, phone.store, {
		...stamps,
		now: () => new Date(),
	});
const today = () => new Date().toISOString().slice(0, 10);
const key = () => ({ context: { idempotencyKey: randomUUID() } });
const synced = async (phone: Phone) => {
	await openTransactionsEnded();
	expect(await phone.store.sync()).toMatchObject({ status: "ok" });
};
async function newExpense(w: World, phone: Phone, title: string) {
	const { expense } = await clientOf(w, phone).expenses.create(
		{ title, amount: "1000", currency: "ARS", date: today() },
		key(),
	);
	return expense.id;
}
const editAs = (w: World, phone: Phone, id: string, title: string) =>
	clientOf(w, phone).expenses.update(
		{
			id,
			title,
			amount: "900000",
			currency: "ARS",
			date: today(),
		},
		key(),
	);
const listOf = (w: World, phone: Phone) =>
	openSendOn({
		api: w.input.api,
		timed,
		actions: phone.actions,
		now: Date.now,
		newName: () => randomUUID(),
		onProgress: () => {},
	});
const end = (w: World, phone: Phone, how?: typeof YES): Promise<EndResult> =>
	endPeriod({
		api: w.input.api,
		timed,
		store: phone.store,
		isOff: () => true,
		list: () => listOf(w, phone),
		...(how && { how }),
	});
/** What is set aside, each row as "edited Expense Rent", in one order. */
const lossesIn = (issues: readonly Issue[]) =>
	issues
		.flatMap((issue) => (issue.kind === "set_aside" ? issue.rows : []))
		.map(({ change, table, mine }) => `${change} ${table} ${mine?.title ?? ""}`)
		.sort();
const titlesOnServer = async (w: World) =>
	(
		await w.input.api.expenses.list({ limit: 50, filter: "range=all" })
	).items.map(({ title }) => title);

/** Dinner and two accounts are known to both phones. A's edit of it, its taxi and 100 moved to the bank go with a restore before B hears of them; then B turns protection off. */
async function endedWithoutA(w: World) {
	const a = w.phone;
	const dinner = await newExpense(w, a, "Dinner");
	const [cash, bank] = [randomUUID(), randomUUID()];
	for (const [id, name] of [
		[cash, "Cash box"],
		[bank, "New bank"],
	] as const)
		await clientOf(w, a).accounts.create(
			{ id, name, type: "CASH", currency: "ARS", balance: "5000" },
			key(),
		);
	await synced(a);
	const b = await openPhone(w.input);
	await synced(b);
	const restore = await backup(w.userId);
	await editAs(w, a, dinner, "Rent");
	await newExpense(w, a, "Taxi");
	await clientOf(w, a).transfers.create(
		{ fromAccountId: cash, toAccountId: bank, fromAmount: "100" },
		key(),
	);
	await synced(a);
	await restore({ isTold: true });
	await synced(b);
	expect(await w.off({}, b)).toEqual({ ok: true });
	expect(await stateOf(w.userId)).toBe("OFF");
	return { a, dinner };
}
const LACKED = [
	"added AccountLeg ",
	"added AccountLeg ",
	"added Expense Taxi",
	"added Transfer ",
	"edited Expense Rent",
];
const balancesOn = async (w: World, phone: Phone) =>
	(await clientOf(w, phone).accounts.list({})).accounts
		.filter(({ name }) => ["Cash box", "New bank"].includes(name))
		.map(({ name, balance }) => [name, balance.minor])
		.sort();

describe("X6: turned off by a phone that did not know of an upload of this one", () => {
	it("off: only what the server lacks is set aside, of an account with everything in it; what waits is sent, and a change of a set-aside row is held", async () => {
		const w = await on();
		const { a, dinner } = await endedWithoutA(w);
		await newExpense(w, a, "Coffee");
		await editAs(w, a, dinner, "Rent and tax");
		const { receipts } = await w.input.api.protection.state();
		expect(await a.store.period.read(receipts)).toBe("lacking");
		expect(await end(w, a)).toEqual({ ok: false, reason: "server_incomplete" });
		expect(lossesIn(await a.store.issues())).toEqual([]);

		expect(await end(w, a, YES)).toMatchObject({ ok: true });
		await dropAllButRefused(a.actions);
		const issues = (await listOf(w, a)).issues();
		expect(lossesIn(issues)).toEqual(LACKED);
		expect(
			issues.flatMap((i) => (i.kind === "refused" ? [i.error.code] : [])),
		).toEqual(["held"]);
		const there = await titlesOnServer(w);
		expect(there).toEqual(expect.arrayContaining(["Coffee", "Dinner"]));
		for (const title of ["Rent", "Rent and tax", "Taxi"])
			expect(there).not.toContain(title);
	});

	it("on again: this phone goes on in the new vault, where each can be kept", async () => {
		const w = await on();
		const { a } = await endedWithoutA(w);
		expect(await w.on()).toEqual({ ok: true });
		await openTransactionsEnded();
		expect(await a.store.sync()).toMatchObject({ otherPeriod: true });
		const parts = { api: w.input.api, timed, store: a.store };
		expect(await goOnInNewVault(parts)).toBe(false);
		expect(await goOnInNewVault(parts, YES)).toBe(true);
		await synced(a);
		const issues = await a.store.issues();
		expect(lossesIn(issues)).toEqual(LACKED);
		for (const { id, kind } of issues)
			expect(await a.store.retry(id, kind)).toMatchObject({ ok: true });
		await synced(a);
		expect(await a.store.issues()).toEqual([]);
		const c = await openPhone(w.input);
		await synced(c);
		const { items } = await clientOf(w, c).expenses.list({
			limit: 50,
			filter: "range=all",
		});
		expect(items.map(({ title }) => title)).toEqual(
			expect.arrayContaining(["Rent", "Taxi"]),
		);
		// 5,000 each, and 100 moved.
		expect(await balancesOn(w, c)).toEqual([
			["Cash box", 490_000],
			["New bank", 510_000],
		]);
	});
});

it("D: an upload the phone was told failed is stored in another history, which is turned off there: the change made since does not go with the rows", async () => {
	const w = await on();
	const a = w.phone;
	const dinner = await newExpense(w, a, "Dinner");
	await synced(a);
	const before = await backup(w.userId);
	await editAs(w, a, dinner, "Breakfast");
	w.net.after = (request) => {
		if (request.url.endsWith("/vault/writes")) throw new TypeError("lost");
	};
	expect(await a.store.sync()).toMatchObject({ status: "offline" });
	w.net.after = undefined;
	await openTransactionsEnded();
	const other = await backup(w.userId);
	// The history of A never had it, and takes what it says next.
	await before({ isTold: false });
	await editAs(w, a, dinner, "Rent");
	await synced(a);
	await other({ isTold: false });
	const c = await openPhone(w.input);
	await synced(c);
	expect(await w.off({}, c)).toEqual({ ok: true });
	const { receipts } = await w.input.api.protection.state();
	expect(await a.store.period.read(receipts)).toBe("lacking");
	expect(await end(w, a)).toMatchObject({ reason: "server_incomplete" });
	expect(await end(w, a, YES)).toMatchObject({ ok: true });
	expect(lossesIn(await a.store.issues())).toEqual(["edited Expense Rent"]);
	expect(await titlesOnServer(w)).toContain("Breakfast");
});
