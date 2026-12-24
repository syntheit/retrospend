/** What a pending write was priced with is what it is stored at, whatever becomes of the rates meanwhile. */
import { expect, it } from "vitest";
import { LEASE_MS } from "../../src/lease";
import { spend } from "../ledger";
import { type NewWorld, ok, type Phone, type World } from "../world";

const rateOf = async (phone: Phone, id: string) =>
	String(
		(await phone.read<{ exchangeRate: string }>("test.expense", { id }))
			.exchangeRate,
	);
const buy = async (w: World, phone: Phone, title = "Taxi") =>
	ok<{ expense: { id: string } }>(
		await phone.do("test.priced", spend(w, title, "100")),
	).expense.id;
/** Both phones and the vault have it at the rate the person was shown, and the same rates from then on. */
async function storedAt(
	w: World,
	id: string,
	rate: string,
	a: Phone,
	b: Phone,
) {
	for (const phone of [a, b, a, b]) await phone.sync();
	for (const phone of [a, b, await w.fresh()])
		expect(await rateOf(phone, id)).toBe(rate);
	expect(await a.read("test.rates")).toEqual(await b.read("test.rates"));
}

export function ratesSuite(newWorld: NewWorld) {
	it("new rates wait until what was made at the old ones is sent", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const id = await buy(w, a);
		expect(await rateOf(a, id)).toBe("1000");
		w.rate("1600");
		a.faults.writes = async () => {
			throw new Error("offline");
		};
		await a.sync();
		expect(await rateOf(a, id)).toBe("1000");
		a.faults.writes = undefined;
		await a.sync();
		// They are in use as soon as it is.
		expect(await a.read("test.rates")).toEqual(["1000", "1600"]);
		await storedAt(w, id, "1000", a, b);
	});

	it("a write made while the rates are fetched keeps the ones it was priced with", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		w.rate("1600");
		let id = "";
		let shown = "";
		a.faults.rows = {
			rates: async () => {
				const all = await w.baseHost.rows.rates();
				if (!id) {
					id = await buy(w, a);
					shown = await rateOf(a, id);
				}
				return all;
			},
		};
		await a.restart();
		await a.sync();
		expect(shown).toBe("1000");
		await storedAt(w, id, "1000", a, b);
	});

	it("a cleared cache does not take the rates a pending write was priced with", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const id = await buy(w, a);
		w.rate("1600");
		await a.wipeCache();
		a.faults.writes = async () => {
			a.faults.writes = undefined;
			throw new Error("offline");
		};
		await a.sync();
		expect(await rateOf(a, id)).toBe("1000");
		await storedAt(w, id, "1000", a, b);
	});

	it("a write in the app is priced with the new rates once the background task took them, though it is still at work", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		expect(await a.read("test.rates")).toEqual(["1000"]);
		const task = await a.second();
		w.rate("1600");
		// Made before, as time passes with each action: the lease must still hold.
		const taxi = w.action("test.priced", spend(w, "Taxi", "100"));
		let id = "";
		let shown = "";
		a.faults.changes = async (q) => {
			if (!id) {
				const told = await a.store.write(taxi);
				id = ok<{ expense: { id: string } }>(told).expense.id;
				shown = await rateOf(a, id);
			}
			return w.vault.changes(q);
		};
		await task.sync();
		expect(shown).toBe("1600");
		await storedAt(w, id, "1600", a, b);
	});

	it("a write in the app while the background task takes new rates is priced with the ones it is stored at", async () => {
		// The write comes before each step of the task in turn.
		for (let at = 0; at < 12; at++) {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			await a.read("test.rates");
			const task = await a.second();
			w.rate("1600");
			const syncing = task.sync();
			for (let n = 0; n < at; n++) await w.backend.settle();
			const id = await buy(w, a);
			const shown = await rateOf(a, id);
			await syncing;
			await storedAt(w, id, shown, a, b);
		}
	});

	it("an opener that slept before it tidied up leaves the rates another one took", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		w.rate("1100");
		const { swap } = a.actions;
		let id = "";
		let isAsleep = false;
		const sleep = async () => {
			if (isAsleep) return;
			isAsleep = true;
			w.wait(LEASE_MS * 2);
			w.rate("1600");
			const task = await a.second();
			await task.sync();
			const action = w.action("test.priced", spend(w, "Taxi", "100"));
			id = ok<{ expense: { id: string } }>(await task.write(action)).expense.id;
		};
		// Right after its new rates took their number.
		a.actions.swap = async (key, from, to) => {
			const isDone = await swap(key, from, to);
			if (key.startsWith("action:") && to?.includes('"rates"')) await sleep();
			return isDone;
		};
		await a.restart();
		await a.sync();
		expect(isAsleep).toBe(true);
		a.actions.swap = swap;
		w.rate("2500");
		await a.restart();
		expect(await a.read("test.rates")).toEqual(["1000", "1100", "1600"]);
		await storedAt(w, id, "1600", a, b);
	});
}
