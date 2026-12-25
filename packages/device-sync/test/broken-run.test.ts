/**
 * A handler that breaks off (packages/device-server gives up on one that is
 * stuck) can leave a transaction open in the database for good. The store then
 * goes on with a new one made from its stored rows.
 */
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import type { Host } from "../src";
import { headId } from "../src/records";
import { fakeHandlers } from "./fake-handlers";
import { memoryBackend } from "./memory-vault";
import { newWorld, ok, type Phone, p } from "./world";

type Run = Host["handlers"]["run"];
type Client = { $transaction(work: () => Promise<never>): Promise<never> };

/** Changes a row, opens a transaction that never ends, and gives up. */
const breaksOff: Run = async (db, call) => {
	await fakeHandlers.run(db, call);
	void (db.client as Client).$transaction(() => new Promise(() => undefined));
	await new Promise((done) => setTimeout(done, 0));
	expect(() => db.begin()).toThrow("while a transaction is open");
	throw new Error("did not end");
};
/** Breaks off for the action with this title, and answers everything else. */
const breaksOn =
	(title: string): Run =>
	(db, call) =>
		((call.input as { title?: string } | null)?.title === title
			? breaksOff
			: fakeHandlers.run)(db, call);

async function start() {
	const w = await newWorld(await memoryBackend());
	const [a] = await w.phones(1);
	const buy = (title: string) =>
		w.action("expenses.create", {
			id: randomUUID(),
			title,
			amount: "10",
			currency: "ARS",
			date: "2026-12-23",
		});
	return { w, a: a as Phone, buy };
}
const titleOf = async (phone: Phone, id: unknown) =>
	(await phone.read<{ title: string }>("expenses.get", { id })).title;
const idOf = (action: { input: unknown }) =>
	(action.input as { id: string }).id;

it("refuses a new action that breaks off, keeps nothing of it and answers the next call", async () => {
	const { a, buy } = await start();
	const tea = buy("Tea");
	ok(await a.store.write(tea));
	const bad = buy("Bad");
	a.faults.run = breaksOn("Bad");
	expect(await a.store.write(bad)).toMatchObject({
		ok: false,
		error: { code: "internal", status: 500 },
	});
	expect(await titleOf(a, idOf(tea))).toBe("Tea");
	await expect(titleOf(a, idOf(bad))).rejects.toThrow("not_found");
	expect(await a.sync()).toMatchObject({ sent: 1, issues: 0 });

	// The same tap works once the handler does.
	a.faults.run = undefined;
	ok(await a.store.write(bad));
	expect(await titleOf(a, idOf(bad))).toBe("Bad");
});

it("refuses a read that breaks off, and answers the next one", async () => {
	const { w, a } = await start();
	a.faults.run = breaksOff;
	expect(
		await a.store.read({
			route: ["expenses", "get"],
			input: { id: w.id.lunch },
		}),
	).toMatchObject({ ok: false, error: { code: "internal" } });
	a.faults.run = undefined;
	expect(await titleOf(a, w.id.lunch)).toBe("Lunch");
});

it("lists a stored action that breaks off when it runs again, and sends the others", async () => {
	const { w, a, buy } = await start();
	const [tea, bad, cake] = [buy("Tea"), buy("Bad"), buy("Cake")];
	for (const action of [tea, bad, cake]) ok(await a.store.write(action));
	a.faults.run = breaksOn("Bad");
	await a.restart();
	expect(await titleOf(a, idOf(cake))).toBe("Cake");
	expect(await a.sync()).toMatchObject({ status: "ok", issues: 1 });
	expect(await a.issues()).toMatchObject([
		{ kind: "refused", action: { key: bad.key }, error: { code: "internal" } },
	]);
	const other = await w.fresh();
	expect(await titleOf(other, idOf(tea))).toBe("Tea");
	expect(await titleOf(other, idOf(cake))).toBe("Cake");

	a.faults.run = undefined;
	ok(await a.retry(bad.key));
	expect(await a.sync()).toMatchObject({ sent: 1, issues: 0 });
	expect(await titleOf(a, idOf(bad))).toBe("Bad");
});

it("takes an upload in although a read broke off while it was on its way", async () => {
	const { w, a, buy } = await start();
	const tea = buy("Tea");
	ok(await a.store.write(tea));
	a.faults.writes = async (batch) => {
		a.faults.writes = undefined;
		a.faults.run = breaksOff;
		await a.store.read({ route: ["expenses", "get"], input: { id: "x" } });
		a.faults.run = undefined;
		return w.vault.writes(batch);
	};
	expect(await a.sync()).toMatchObject({ status: "ok", sent: 1 });
	expect(await titleOf(a, idOf(tea))).toBe("Tea");
	expect(await a.sync()).toMatchObject({ status: "ok", sent: 0 });
});

it("a write that broke off for a screen that shows incomplete rows is sent once they are complete, and not listed", async () => {
	const { w, a, buy } = await start();
	const tea = buy("Tea");
	ok(await a.store.write(tea));
	// What the write needs is not among the rows a cleared phone could read yet.
	let isHalf = true;
	a.faults.run = (db, call) =>
		(isHalf ? breaksOn("Tea") : fakeHandlers.run)(db, call);
	a.faults.changes = async (q) => {
		const page = await w.vault.changes(q);
		const head = headId(p, w.keys);
		return { ...page, records: page.records.filter(({ id }) => id !== head) };
	};
	await a.wipeCache();
	await a.sync();
	expect(await a.store.isPartial()).toBe(true);
	expect(await titleOf(a, w.id.lunch)).toBe("Lunch");
	isHalf = false;
	a.faults.changes = undefined;
	expect(await a.sync()).toMatchObject({ status: "ok", sent: 1, issues: 0 });
	expect(await titleOf(await w.fresh(), idOf(tea))).toBe("Tea");
});

it("a write that was given up on in a screen, as by a phone that slept meanwhile, is run anew when it is sent", async () => {
	const { w, a, buy } = await start();
	const tea = buy("Tea");
	ok(await a.store.write(tea));
	await a.restart();
	a.faults.run = breaksOn("Tea");
	expect(await titleOf(a, w.id.lunch)).toBe("Lunch");
	a.faults.run = undefined;
	expect(await a.sync()).toMatchObject({ status: "ok", sent: 1, issues: 0 });
	expect(await titleOf(a, idOf(tea))).toBe("Tea");
});
