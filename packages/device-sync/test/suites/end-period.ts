/**
 * A period that ended without all this phone had confirmed (X6 of
 * docs/roadmap/plan-content-binding.md): before its rows go, what the other side
 * lacks of them is set aside. In the clear the server's rows are read
 * (`keepBeside`); in a vault that was turned on again they wait for its first
 * pull (`startOver`).
 */
import type { WireRecord } from "@retrospend/api-contract/protection-rows";
import { describe, expect, it } from "vitest";
import { confirmedIn, type SetAsideRow } from "../../src";
import { countWaiting } from "../../src/action-log";
import { openCore } from "../../src/core";
import { createPeriod, newPeriod } from "../../src/period";
import { headId, recordId } from "../../src/records";
import type { Receipt } from "../../src/types";
import { balanceOf, spend, titles } from "../ledger";
import { Crash, type NewWorld, ok, type Phone, p, type World } from "../world";
import { decideOnJar, givenUpElsewhere, jarWaits } from "./restore";

export const YES = { without: true } as const;
const edit = (w: World, title: string, amount: string) => ({
	id: w.id.lunch,
	title,
	amount,
	currency: "ARS",
	date: "2026-12-23",
});
export const rowsOf = async (w: World, phone: Phone): Promise<WireRecord[]> =>
	(await confirmedIn({ crypto: p, keys: () => w.keys }, phone.cache())).rows;
const sayingOf = ({ change, table, mine, was, columns }: SetAsideRow) => {
	const row = mine ?? was ?? {};
	const what = row.title ?? row.name ?? row.amount;
	return `${change} ${table} ${what}${columns ? ` (${columns})` : ""}`;
};
/** Each choice as its rows, in one order. */
export const choicesOn = async (phone: Phone) =>
	(await phone.issues())
		.flatMap((issue) =>
			issue.kind === "set_aside" ? [issue.rows.map(sayingOf).sort()] : [],
		)
		.sort((a, b) => (a.join() < b.join() ? -1 : 1));

/**
 * A did what B never heard of: it changed Lunch, bought a taxi from cash and
 * deleted a category. B turns protection off, and its rows are the server's.
 */
export async function endedByB(w: World) {
	const [a, b] = await w.phones(2);
	const receipt = (await b.store.period.receiptFor()) as Receipt;
	const rows = await rowsOf(w, b);
	const before = await w.pulled();
	ok(await a.do("expenses.update", edit(w, "Rent", "900000")));
	ok(await a.do("expenses.create", spend(w, "Taxi", "100")));
	ok(await a.do("categories.delete", { params: { id: w.id.red } }));
	expect(await a.sync()).toMatchObject({ status: "ok", sent: 3 });
	expect(await a.store.period.read([receipt])).toBe("lacking");
	return { a, b, receipt, rows, before };
}
export const LACKED = [
	["added AccountLeg -100", "added Expense Taxi"],
	["edited Expense Rent (amount,title)"],
	["removed Category red"],
];

export function endPeriodSuite(newWorld: NewWorld) {
	describe("turned off by a phone that did not know of an upload of this one", () => {
		it("X6: the copy may go once all that the server's rows lack is set aside, and only where the person said yes", async () => {
			const w = await newWorld();
			const { a, receipt, rows } = await endedByB(w);
			const { period } = a.store;
			for (const how of [undefined, YES])
				expect(await period.mayGo([receipt], how)).toBe(false);
			await period.keepBeside(rows, [receipt]);
			expect(await choicesOn(a)).toEqual(LACKED);
			expect(await period.mayGo([receipt])).toBe(false);
			expect(await period.mayGo([receipt], YES)).toBe(true);
			await a.restart();
			expect(await a.store.period.mayGo([receipt], YES)).toBe(true);
			// Of another end nothing was compared, and of none there is nothing to say.
			const later = (await a.store.period.receiptWithout()) as Receipt;
			for (const other of [[later], [receipt, later], []])
				expect(await a.store.period.mayGo(other, YES)).toBe(false);
			// One of another period, which the server lists too, says nothing of this one.
			const strange = { ...receipt, tag: newPeriod(p) };
			expect(await a.store.period.mayGo([strange, receipt], YES)).toBe(true);
			for (const none of [[], [strange]])
				await expect(a.store.period.keepBeside(rows, none)).rejects.toThrow(
					"No receipt",
				);
		});

		it("a row nobody ever touched here is set aside too when the server has none", async () => {
			const w = await newWorld();
			const { a, receipt, rows } = await endedByB(w);
			const less = rows.filter(({ row }) => row.id !== w.id.blue);
			expect(less).toHaveLength(rows.length - 1);
			await a.store.period.keepBeside(less, [receipt]);
			expect((await choicesOn(a)).flat()).toContain("added Category blue");
		});

		it("nothing is set aside when the server's rows have it all, and a receipt that reads whole asks for none of it", async () => {
			const w = await newWorld();
			const { a, b, receipt } = await endedByB(w);
			await b.sync();
			await a.store.period.keepBeside(await rowsOf(w, b), [receipt]);
			expect(await a.issues()).toEqual([]);
			const whole = (await b.store.period.receiptFor()) as Receipt;
			expect(await a.store.period.mayGo([whole])).toBe(true);
		});

		it("stopped before any write of it, it is done again and lists each loss once", async () => {
			let isDone = false;
			const halfway = new Set<number>();
			for (let step = 0; !isDone; step++) {
				const w = await newWorld();
				const { a, receipt, rows } = await endedByB(w);
				a.faults.crashIn = step;
				isDone = await a.store.period.keepBeside(rows, [receipt]).then(
					() => true,
					(error) => {
						if (error instanceof Crash) return false;
						throw error;
					},
				);
				a.faults.crashIn = undefined;
				await a.restart();
				// Known to be done only when all of it is stored.
				if (await a.store.period.mayGo([receipt], YES)) {
					expect(await choicesOn(a), `${step}`).toEqual(LACKED);
					continue;
				}
				halfway.add((await a.issues()).length);
				// Lunch is changed on the web before it runs again.
				const since = rows.map((r) =>
					r.row.id === w.id.lunch
						? { ...r, row: { ...r.row, title: "Lunch with Ana" } }
						: r,
				) as WireRecord[];
				await a.store.period.keepBeside(since, [receipt]);
				expect(await choicesOn(a), `${step}`).toEqual(LACKED);
				expect(await a.store.period.mayGo([receipt], YES)).toBe(true);
				expect(step).toBeLessThan(40);
			}
			expect([...halfway]).toEqual([0, 1, 2, 3]);
		});

		it("a row that was taken in since makes it count for nothing", async () => {
			const w = await newWorld();
			const { a, b, receipt, rows } = await endedByB(w);
			await a.store.period.keepBeside(rows, [receipt]);
			// The server says ON again, with the vault of before.
			await b.sync();
			ok(await b.do("expenses.create", spend(w, "Tea", "5")));
			await b.sync();
			await a.sync();
			expect(await titles(a)).toContain("Tea");
			expect(await a.store.period.mayGo([receipt], YES)).toBe(false);
		});

		it("what an earlier end listed stays when this phone holds something else since", async () => {
			const w = await newWorld();
			const { a, b, receipt, rows, before } = await endedByB(w);
			await a.store.period.keepBeside(rows, [receipt]);
			// ON again, where B wrote over Lunch without seeing the 900,000.
			await w.restore(before);
			await b.sync();
			for (const amount of ["1", "2"]) {
				ok(await b.do("expenses.update", edit(w, "Lunch", amount)));
				await b.sync();
			}
			await a.sync();
			expect(await a.read("expenses.get", { id: w.id.lunch })).toMatchObject({
				amount: "2",
			});
			const now = await rowsOf(w, b);
			await a.store.period.keepBeside(now, [receipt]);
			expect((await choicesOn(a)).flat()).toContain(
				"edited Expense Rent (amount,title)",
			);
		});

		it("rows that are shown under a head nobody can read are set aside too", async () => {
			const w = await newWorld();
			const { a, receipt, rows } = await endedByB(w);
			await w.backend.damage(headId(p, w.keys));
			await a.wipeCache();
			for (let n = 0; n < 3; n++) await a.sync();
			expect(await a.store.isUnsure()).toBe(true);
			expect(await a.store.period.read([receipt])).toBe("lacking");
			await a.store.period.keepBeside(rows, [receipt]);
			expect((await choicesOn(a)).flat()).toEqual(LACKED.flat());
		});
	});

	describe("and turned on again since", () => {
		// The next vault numbers its versions from 1, and a list has 32: after 40 the
		// two name none in common, and only `isOfBefore` says that this is another one.
		for (const edits of [1, 40])
			it(`a row with ${edits} versions of before is held against the new vault, whatever its times say`, async () => {
				const w = await newWorld();
				const [a, b] = await w.phones(2);
				for (let n = 0; n < edits; n++) {
					ok(await a.do("expenses.update", edit(w, "Lunch", `${n + 20}`)));
					await a.sync();
				}
				await b.sync();
				const receipt = (await b.store.period.receiptFor()) as Receipt;
				const rows = await rowsOf(w, b);
				ok(await a.do("expenses.update", edit(w, "Rent", "900000")));
				await a.sync();
				await w.restore([]);
				await w.upload(rows, newPeriod(p));
				const c = await w.fresh();
				ok(await c.do("expenses.update", edit(w, "Supper", "7")));
				await c.sync();
				await a.sync();
				expect(await a.store.period.startOver([receipt], YES)).toBe(true);
				for (let n = 0; n < 2; n++) await a.sync();
				expect((await choicesOn(a)).flat()).toEqual([
					"edited Expense Rent (amount,title)",
				]);
			});

		/** The vault of the next period, made of the server's rows. */
		const onAgain = async (
			w: World,
			rows: readonly WireRecord[],
			keys: "same" | "new",
		) => {
			if (keys === "new") await w.newKeySet();
			await w.restore([]);
			await w.upload(rows, newPeriod(p));
		};
		for (const keys of ["same", "new"] as const)
			it(`X6: this phone goes on in the new vault, and what that lacks is set aside and can be kept (${keys} keys)`, async () => {
				const w = await newWorld();
				const { a, receipt, rows } = await endedByB(w);
				await onAgain(w, rows, keys);
				expect(await a.sync()).toMatchObject({ otherPeriod: true });
				expect(await a.store.period.startOver([receipt])).toBe(false);
				expect(await a.store.period.startOver([receipt], YES)).toBe(true);
				// Nothing of before is shown for the new vault's.
				await expect(
					a.read("expenses.get", { id: w.id.lunch }),
				).rejects.toThrow("not_ready");
				await a.restart();
				for (let n = 0; n < 2; n++)
					expect(await a.sync()).toMatchObject({ status: "ok" });
				expect(await choicesOn(a)).toEqual(LACKED);
				expect(await a.rows()).toEqual(await (await w.fresh()).rows());
				for (const { id } of await a.issues()) ok(await a.retry(id));
				expect(await a.sync()).toMatchObject({ status: "ok", issues: 0 });
				const c = await w.fresh();
				expect(await titles(c)).toEqual(["Rent", "Taxi"]);
				expect(await balanceOf(c, w.id.cash)).toBe("900");
			});

		it("stopped before any write of the way over, nothing is lost and each loss is listed once", async () => {
			let isDone = false;
			for (let step = 0; !isDone; step++) {
				const w = await newWorld();
				const { a, receipt, rows } = await endedByB(w);
				await onAgain(w, rows, "same");
				await a.sync();
				a.faults.crashIn = step;
				isDone = await a.store.period
					.startOver([receipt], YES)
					.then(() => a.sync())
					.then(
						() => a.faults.crashIn !== undefined,
						(error) => {
							if (error instanceof Crash) return false;
							throw error;
						},
					);
				a.faults.crashIn = undefined;
				await a.restart();
				if ((await a.sync()).otherPeriod)
					expect(await a.store.period.startOver([receipt], YES)).toBe(true);
				for (let n = 0; n < 2; n++) await a.sync();
				expect(await choicesOn(a), `${step}`).toEqual(LACKED);
				expect(step).toBeLessThan(80);
			}
		});

		it("listed while protection was off, each loss is listed once at every moment of the first sync of the new vault (seed 24020156)", async () => {
			let isDone = false;
			for (let step = 0; !isDone; step++) {
				const w = await newWorld();
				const { a, receipt, rows } = await endedByB(w);
				// The app died before the rows went, and it is on again by the next start.
				await a.store.period.keepBeside(rows, [receipt]);
				await onAgain(w, rows, "same");
				await a.sync();
				expect(await a.store.period.startOver([receipt], YES)).toBe(true);
				a.faults.crashIn = step;
				isDone = await a.sync().then(
					() => a.faults.crashIn !== undefined,
					(error) => {
						if (error instanceof Crash) return false;
						throw error;
					},
				);
				a.faults.crashIn = undefined;
				await a.restart();
				expect(await choicesOn(a), `${step}`).toEqual(LACKED);
				expect(step).toBeLessThan(80);
			}
		});

		it("a later change of the same field in the new vault does not hide the one of before", async () => {
			const w = await newWorld();
			const { a, receipt, rows } = await endedByB(w);
			await onAgain(w, rows, "same");
			const c = await w.fresh();
			ok(await c.do("expenses.update", edit(w, "Supper", "7")));
			await c.sync();
			await a.sync();
			expect(await a.store.period.startOver([receipt], YES)).toBe(true);
			for (let n = 0; n < 2; n++) await a.sync();
			expect(await choicesOn(a)).toEqual(LACKED);
		});

		it("an account whose entries went while nobody could read its record takes its question into the new vault", async () => {
			for (const [how, balance, isAsked] of [
				// By hand 15 without the taxi of 20, and -5 with it.
				["without them", "-5", true],
				["jar first", "-25", true],
				["jar last", "-5", false],
			] as const) {
				const w = await newWorld();
				const { a, id, jar } = await jarWaits(w);
				const other = await givenUpElsewhere(w, jar);
				const receipt = (await other.store.period.receiptWithout()) as Receipt;
				await onAgain(w, await rowsOf(w, other), "same");
				await a.sync();
				expect(await a.store.period.startOver([receipt], YES)).toBe(true);
				for (let n = 0; n < 2; n++) await a.sync();
				expect(await decideOnJar(a, id, how), how).toMatchObject({
					balance,
					asked: isAsked ? [[id, false]] : [],
				});
			}
		});

		it("with a receipt that reads whole the rows go, and nothing is asked", async () => {
			const w = await newWorld();
			const { a, b } = await endedByB(w);
			await b.sync();
			const whole = (await b.store.period.receiptFor()) as Receipt;
			await onAgain(w, await rowsOf(w, b), "same");
			await a.sync();
			expect(await a.store.period.startOver([whole])).toBe(true);
			expect(await a.rows()).toEqual({});
			for (let n = 0; n < 2; n++) await a.sync();
			expect(await a.issues()).toEqual([]);
			expect(await titles(a)).toEqual(["Rent", "Taxi"]);
		});
	});

	/**
	 * A finds 868 in cash where the rows say 1000, and types it: a leg of -132.
	 * The app dies at this step of the sync that sends it. A restore takes the
	 * upload, B buys a taxi for 14 and turns protection off. Null: it did not die.
	 * A also lists an expense that was refused, as B had deleted its account.
	 */
	async function diesAfterTyping(step: number) {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const bus = { ...spend(w, "Bus", "3"), accountId: w.id.bank };
		ok(await a.do("expenses.create", bus));
		ok(await b.do("accounts.delete", { id: w.id.bank }));
		await b.sync();
		await a.sync();
		expect((await a.issues()).map((i) => i.kind)).toEqual(["refused"]);
		const backup = await w.pulled();
		ok(await a.do("accounts.updateBalance", { id: w.id.cash, balance: "868" }));
		a.faults.crashIn = step;
		const lives = await a.sync().then(
			() => a.faults.crashIn !== undefined,
			(error) => {
				if (error instanceof Crash) return false;
				throw error;
			},
		);
		a.faults.crashIn = undefined;
		await a.restart();
		if (lives) return null;
		await w.restore(backup);
		await b.sync();
		ok(await b.do("expenses.create", spend(w, "Taxi", "14")));
		await b.sync();
		const receipt = (await b.store.period.receiptFor()) as Receipt;
		return { w, a, receipt, rows: await rowsOf(w, b) };
	}
	const TYPED = [["added AccountLeg -132", "added AssetSnapshot undefined"]];

	it("a change that was taken in as the app died is listed or runs again, never both: over to the new vault (seed 80)", async () => {
		const ends = new Set<string>();
		for (let step = 0; ; step++) {
			const day = await diesAfterTyping(step);
			if (!day) break;
			const { w, a, receipt, rows } = day;
			await w.restore([]);
			await w.upload(rows, newPeriod(p));
			expect(await a.store.period.startOver([receipt], YES)).toBe(true);
			for (let n = 0; n < 2; n++) await a.sync();
			const listed = await choicesOn(a);
			// By hand. Not known to be stored it is sent now, and cash holds what was
			// typed: 868. Known to be stored it is lost with the period, so cash is
			// 1000 less 14, and with the 132 that are kept 854.
			const isListed = listed.length > 0;
			expect(listed, `${step}`).toEqual(isListed ? TYPED : []);
			expect(await balanceOf(a, w.id.cash), `${step}`).toBe(
				isListed ? "986" : "868",
			);
			for (const { id, kind } of await a.issues())
				if (kind === "set_aside") ok(await a.retry(id));
			expect(await a.sync()).toMatchObject({ status: "ok", issues: 1 });
			expect(await balanceOf(a, w.id.cash), `${step}`).toBe(
				isListed ? "854" : "868",
			);
			ends.add(isListed ? "listed" : "sent");
			expect(step).toBeLessThan(60);
		}
		expect([...ends].sort()).toEqual(["listed", "sent"]);
	});

	it("a change that was taken in as the app died is listed or waits, never both: held against the server's rows (seed 80)", async () => {
		const ends = new Set<string>();
		for (let step = 0; ; step++) {
			const day = await diesAfterTyping(step);
			if (!day) break;
			const { a, receipt, rows } = day;
			// As on a phone without its keys.
			a.lock();
			await a.store.period.keepBeside(rows, [receipt], YES);
			const [listed, waiting] = [
				await choicesOn(a),
				await countWaiting(a.actions),
			];
			// What waits is sent as an ordinary call next: 868 typed anew.
			expect([listed, waiting], `${step}`).toEqual(
				waiting === 0 ? [TYPED, 0] : [[], 1],
			);
			ends.add(waiting === 0 ? "listed" : "waits");
			expect(step).toBeLessThan(60);
		}
		expect([...ends].sort()).toEqual(["listed", "waits"]);
	});

	it("a change whose upload a head names is not taken for sent before its rows are here too: half a pull, and the period ends", async () => {
		for (const isOn of [true, false]) {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			const backup = await w.pulled();
			ok(
				await a.do("accounts.updateBalance", { id: w.id.cash, balance: "868" }),
			);
			// Stored, and nobody tells A. Then its cache is gone.
			const offline = async () => {
				throw new TypeError("offline");
			};
			a.faults.writes = async (batch) => {
				a.faults.changes = offline;
				await w.vault.writes(batch);
				return offline();
			};
			await a.sync();
			a.faults.writes = undefined;
			await a.wipeCache();
			// The new pull is cut off after the head, which names the upload.
			const head = (await w.pulled()).filter((r) => r.id === headId(p, w.keys));
			a.faults.changes = async (q) => {
				a.faults.changes = offline;
				const page = await w.vault.changes(q);
				return { ...page, records: head, hasMore: true };
			};
			expect(await a.sync()).toMatchObject({ status: "offline" });
			a.faults.changes = undefined;
			const [[, feed] = ["", "{}"]] = await a.cache().entries("feed");
			expect(JSON.parse(feed)).toMatchObject({
				complete: false,
				head: { version: head[0]?.version },
			});
			// A restore takes the upload, B buys a taxi for 14, and the period ends.
			await w.restore(backup);
			await b.sync();
			ok(await b.do("expenses.create", spend(w, "Taxi", "14")));
			await b.sync();
			const receipt = (await b.store.period.receiptFor()) as Receipt;
			const rows = await rowsOf(w, b);
			if (!isOn) await a.store.period.keepBeside(rows, [receipt], YES);
			else {
				await w.restore([]);
				await w.upload(rows, newPeriod(p));
				expect(await a.store.period.startOver([receipt], YES)).toBe(true);
			}
			// It has no row of it to list, so the change itself is all there is.
			expect(await choicesOn(a)).toEqual([]);
			expect(await countWaiting(a.actions), `${isOn}`).toBe(1);
			if (!isOn) continue;
			// By hand: what was typed is sent now, over the 986 there.
			for (let n = 0; n < 2; n++) await a.sync();
			expect(await balanceOf(await w.fresh(), w.id.cash)).toBe("868");
		}
	});

	it("rows that were shown under a head nobody can read are not gone without a word when the account has other keys", async () => {
		const w = await newWorld();
		const { a, rows } = await endedByB(w);
		expect((await a.issues()).length).toBe(0);
		await w.backend.damage(headId(p, w.keys));
		// It never read a head, so it is in no period that a receipt could end.
		const c = await w.fresh();
		await c.sync();
		expect(await c.store.isUnsure()).toBe(true);
		expect(await titles(c)).toEqual(["Rent", "Taxi"]);
		await w.newKeySet();
		await w.restore([]);
		await w.upload(rows, newPeriod(p));
		for (let n = 0; n < 3; n++) await c.sync();
		expect(await titles(c)).toEqual(["Lunch"]);
		expect((await choicesOn(c)).flat()).toEqual(
			expect.arrayContaining([
				"added Expense Taxi",
				"edited Expense Rent (amount,title)",
			]),
		);
	});

	it("nobody can leave a period without saying what its receipts came to", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const lunch = recordId(p, w.keys, "Expense", w.id.lunch);
		expect(Object.keys(await a.rows())).toContain(lunch);
		const leave = async () => {
			const core = await openCore({} as never);
			// @ts-expect-error What the receipts came to is asked for.
			await createPeriod(core).leave();
		};
		await expect(leave()).rejects.toThrow();
	});
}
