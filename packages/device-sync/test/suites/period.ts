/** Protection turned off and on again elsewhere: whose vault this is, and what a receipt allows. */
import { receiptTag } from "@retrospend/crypto";
import { expect, it } from "vitest";
import { recordId } from "../../src/records";
import type { Receipt } from "../../src/types";
import { balanceOf, spend, titles } from "../ledger";
import { type NewWorld, ok, type Phone, p, type World } from "../world";

const kinds = async (phone: Phone) =>
	(await phone.issues()).map((i) => i.kind).sort();
const buy = async (w: World, phone: Phone, title: string, amount: string) =>
	ok(await phone.do("expenses.create", spend(w, title, amount)));
/** One phone turns protection off and leaves its receipt; then it is turned on again. `keys`: with another key set. */
async function offAndOn(w: World, by: Phone, keys: "same" | "new") {
	const receipt = (await by.store.period.receiptFor()) as Receipt;
	if (keys === "new") await w.newKeySet();
	else {
		await w.restore([]);
		await w.upload();
	}
	return receipt;
}

export function periodSuite(newWorld: NewWorld) {
	it("a phone that slept through an off and on goes on in the new vault with a receipt that fits, and its unsent writes too", async () => {
		for (const keys of ["same", "new"] as const) {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			await buy(w, a, "Old", "1");
			await a.sync();
			await b.sync();
			await buy(w, b, "Taxi", "100");
			ok(await b.do("expenses.delete", { params: { id: w.id.lunch } }));
			const receipt = await offAndOn(w, a, keys);
			await a.restart();
			// Deleted in the plain account in between, so the phone's delete is refused.
			const gone = recordId(p, w.keys, "Expense", w.id.lunch);
			await w.put({
				[gone]: { table: "Expense", id: w.id.lunch, deleted: true },
			});
			expect(await b.sync(), keys).toMatchObject({
				status: "syncing",
				otherPeriod: true,
				sent: 0,
			});
			expect(await b.store.period.fits([receipt])).toBe(true);
			expect(await b.store.period.startOver([receipt])).toBe(true);
			expect(await b.sync()).toMatchObject({ status: "ok", sent: 1 });
			expect(await b.issues()).toMatchObject([
				{ kind: "refused", action: { route: ["expenses", "delete"] } },
			]);
			// What was confirmed in the old vault is not carried over.
			expect(await titles(b)).toEqual(["Taxi"]);
			expect(await b.rows()).toEqual(await (await w.fresh()).rows());
			expect(await balanceOf(b, w.id.cash)).toBe("900");
			expect((await b.store.period.known())?.secret).not.toBe(undefined);
			// That receipt is of the period before.
			expect(await b.store.period.fits([receipt])).toBe(false);
		}
	});

	it("without a receipt that fits nothing is dropped or sent, and the unsent writes are held and listed", async () => {
		for (const keys of ["same", "new"] as const) {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			await buy(w, a, "Old", "1");
			await a.sync();
			// The other phone knows a newer head than the one the receipt names.
			const early = (await a.store.period.receiptFor()) as Receipt;
			await b.sync();
			await buy(w, b, "Tea", "10");
			await b.sync();
			await buy(w, b, "Taxi", "100");
			const before = await b.rows();
			const own = await b.store.period.known();
			await offAndOn(w, a, keys);
			b.faults.writes = async () => expect.unreachable();
			const bad: Receipt[] = [
				early,
				{ head: 99, tag: early.tag },
				{ head: 0, tag: "" },
				{ head: 99, tag: receiptTag(p, new Uint8Array(32), w.userId, 99) },
				// Turned off without lost records: not a whole one.
				{
					head: 99,
					tag: receiptTag(
						p,
						Buffer.from(own?.secret as string, "base64url"),
						w.userId,
						99,
						"turned-off-incomplete",
					),
				},
			];
			for (let n = 0; n < 2; n++) {
				expect(await b.sync()).toMatchObject({
					status: "syncing",
					otherPeriod: true,
				});
				expect(await b.store.period.fits(bad)).toBe(false);
				expect(await b.store.period.startOver(bad)).toBe(false);
				expect(await b.issues()).toMatchObject([
					{ kind: "held", action: { input: { title: "Taxi" } } },
				]);
				expect(await b.rows()).toEqual(before);
				expect(await b.store.period.known()).toEqual(own);
				await b.restart();
			}
			const [held] = await b.issues();
			expect(await b.store.retry(held?.id as string)).toMatchObject({
				error: { code: "other_period" },
			});
			expect(await kinds(b)).toEqual(["held"]);
			await b.store.discard(held?.id as string);
			expect(await b.issues()).toEqual([]);
			expect(await b.kept()).toHaveLength(1);
		}
	});

	it("an old head of an earlier period served again is not taken for a newer one, and the phone goes on when its own vault is back", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		for (const title of ["One", "Two", "Three"]) {
			await buy(w, a, title, "1");
			await a.sync();
		}
		await b.sync();
		const old = await w.pulled();
		const receipt = await offAndOn(w, a, "same");
		expect(await b.store.period.startOver([receipt])).toBe(true);
		const now = await w.pulled();
		// Right after it left that period, and once it is in the new one.
		for (const isIn of [false, true]) {
			await w.restore(old);
			await buy(w, b, `Taxi ${isIn}`, "100").catch(() => undefined);
			expect(await b.sync()).toMatchObject({ otherPeriod: true, sent: 0 });
			await w.restore(now);
			expect(await b.sync()).toMatchObject({ status: "ok" });
			expect(await kinds(b)).toEqual([]);
			expect(await titles(b)).toEqual(
				isIn ? ["Lunch", "Taxi true"] : ["Lunch"],
			);
		}
	});

	it("the highest head a phone confirmed stays through a restore, a cleared cache and a session that ended", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		for (const title of ["One", "Two"]) {
			await buy(w, a, title, "1");
			await a.sync();
		}
		await b.sync();
		const known = await a.store.period.known();
		expect(known?.head).toBe(3);
		await w.restore(backup);
		await a.sync();
		expect(await a.store.period.known()).toEqual(known);
		await a.wipeCache();
		await a.sync();
		expect(await a.store.period.known()).toEqual(known);
		// So a receipt made on what the restore left does not fit.
		const fresh = await w.fresh();
		const low = (await fresh.store.period.receiptFor()) as Receipt;
		expect(low.head).toBe(1);
		expect(await a.store.period.fits([low])).toBe(false);
		const { userId } = w;
		const secret = Uint8Array.from(
			Buffer.from(known?.secret as string, "base64url"),
		);
		const high = { head: 3, tag: receiptTag(p, secret, userId, 3) };
		// Nor has this phone the rows of that head any more: it raises one first.
		for (const { id } of await a.issues()) await a.store.discard(id);
		expect(await a.store.period.receiptFor()).toBeNull();
		expect(await a.store.period.raiseHead()).toBe(true);
		expect((await a.store.period.receiptFor())?.head).toBe(4);
		expect(await a.store.period.fits([low, high])).toBe(false);
		expect(
			await a.store.period.fits([
				{ head: 4, tag: receiptTag(p, secret, userId, 4) },
			]),
		).toBe(true);
	});

	it("a head is raised in turn with the syncs around it, never beside one", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		let running = 0;
		let most = 0;
		a.faults.changes = async (q) => {
			most = Math.max(most, ++running);
			const page = await w.vault.changes(q);
			running--;
			return page;
		};
		const [, , raised] = await Promise.all([
			a.sync(),
			a.sync(),
			a.store.period.raiseHead(),
			a.sync(),
		]);
		expect(raised).toBe(true);
		expect(most).toBe(1);
	});

	it("a raised head makes a receipt already shown out of date, with or without anything to send", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const receipt = (await a.store.period.receiptFor()) as Receipt;
		const before = await a.rows();
		expect(await b.store.period.fits([receipt])).toBe(true);
		expect(await a.store.period.raiseHead()).toBe(true);
		expect(await a.store.period.fits([receipt])).toBe(false);
		expect(await a.rows()).toEqual(before);
		await b.sync();
		expect(await b.store.period.fits([receipt])).toBe(false);
		await buy(w, b, "Taxi", "100");
		expect(await b.store.period.raiseHead()).toBe(true);
		await a.sync();
		expect(await titles(a)).toEqual(["Lunch", "Taxi"]);
		expect((await a.store.period.known())?.head).toBe(3);
		// Not said to be out of date when the server did not take it.
		b.faults.writes = async () => {
			throw new Error("offline");
		};
		expect(await b.store.period.raiseHead()).toBe(false);
	});
}
