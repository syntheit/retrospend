/**
 * What a phone can say of a vault by the two sums in its head, and which writes go
 * in each state of it (src/due.ts): every write beside an ordinary change, which
 * has to arrive wherever the head can be read.
 */
import { describe, expect, it } from "vitest";
import { DiscardRefused } from "../../src/mend";
import { headId, openWire, type Payload, recordId } from "../../src/records";
import type { Damage } from "../backend";
import { spend } from "../ledger";
import { type NewWorld, ok, type Phone, p, type World } from "../world";

type Table = "Expense" | "Category" | "AssetAccount";
const recordOf = (w: World, table: Table, id: string) =>
	recordId(p, w.keys, table, id);
const lunchIn = (w: World) => recordOf(w, "Expense", w.id.lunch);
const redIn = (w: World) => recordOf(w, "Category", w.id.red);
const blueIn = (w: World) => recordOf(w, "Category", w.id.blue);
const cashIn = (w: World) => recordOf(w, "AssetAccount", w.id.cash);
const headIn = (w: World) => headId(p, w.keys);
const syncs = async (phone: Phone, times = 3) => {
	for (let n = 0; n < times; n++) await phone.sync();
};
const kinds = async (phone: Phone) =>
	(await phone.issues()).map(({ kind }) => kind).sort();
const about = async (phone: Phone, id: string) =>
	(await phone.issues()).find((issue) => issue.id === id);
const edit = async (w: World, phone: Phone, title: string) =>
	phone.do("expenses.update", {
		id: w.id.lunch,
		title,
		amount: "12.5",
		currency: "ARS",
		date: "2026-12-23",
	});
const rename = async (phone: Phone, id: string, name: string) =>
	ok(await phone.do("categories.update", { id, name }));
/** `more` may take the account away. */
const buy = async (w: World, phone: Phone, title: string, more = {}) =>
	ok<{ expense: { id: string } }>(
		await phone.do("expenses.create", { ...spend(w, title, "100"), ...more }),
	).expense.id;
/** What the vault holds under an id: its version, and what it says when it opens. */
async function inVault(w: World, id: string) {
	const wire = (await w.pulled()).find((r) => r.id === id);
	const opened = wire && openWire(p, w.keys, wire);
	const payload: Payload =
		opened && "payload" in opened ? opened.payload : { damaged: true };
	return { version: wire?.version, payload };
}
const headNow = async (w: World) => (await inVault(w, headIn(w))).payload;
/** The titles of all expenses in the vault. */
async function titlesIn(w: World): Promise<string[]> {
	const all = (await w.pulled()).flatMap((wire) => {
		const opened = openWire(p, w.keys, wire);
		return "payload" in opened && opened.payload.table === "Expense"
			? [String((opened.payload.row as Payload | undefined)?.title)]
			: [];
	});
	return all.sort();
}
const hides = (w: World, phone: Phone, id: string) => {
	phone.faults.changes = async (q) => {
		const page = await w.vault.changes(q);
		return { ...page, records: page.records.filter((r) => r.id !== id) };
	};
};

type State = "all_there" | "some_missing" | "headless";
const DOUBTS: readonly State[] = ["all_there", "some_missing", "headless"];
/**
 * Brings the vault into a state for this phone, by things that touch neither
 * Lunch nor Red nor Cash. Answers what ends it.
 */
async function comesInto(
	state: State,
	w: World,
	phone: Phone,
): Promise<() => Promise<unknown>> {
	if (state === "headless") {
		await w.backend.damage(headIn(w));
		return () => phone.discard(headIn(w));
	}
	const other = await w.fresh();
	if (state === "all_there") {
		// The nonce is gone of a version this phone has no copy of. The other one has.
		await rename(other, w.id.blue, "Azul");
		await other.sync();
		await w.backend.damage(blueIn(w), { nonce: true });
		return () => syncs(other);
	}
	const hidden = await buy(w, other, "Hidden", { accountId: null });
	hides(w, phone, recordOf(w, "Expense", hidden));
	await other.sync();
	return async () => {
		phone.faults.changes = undefined;
		await phone.retry(headIn(w));
	};
}
/** What the list says of the doubt itself. */
const SAYS: Record<State, string[]> = {
	all_there: ["altered", "withheld"],
	some_missing: ["withheld"],
	headless: ["altered"],
};

export function proofSuite(newWorld: NewWorld) {
	describe("which writes go in a vault that is not proven", () => {
		it.each(DOUBTS)("an ordinary change: %s", async (state) => {
			const w = await newWorld();
			const [a] = await w.phones(1);
			const end = await comesInto(state, w, a);
			await syncs(a);
			expect(await kinds(a)).toEqual(SAYS[state]);
			ok(await edit(w, a, "Dinner"));
			await syncs(a);
			ok(await edit(w, a, "Supper"));
			await syncs(a);
			const isWaiting = state === "headless";
			expect(await titlesIn(w)).toContain(isWaiting ? "Lunch" : "Supper");
			// The difference stays: the change did not explain it away.
			expect(await kinds(a)).toEqual(SAYS[state]);
			expect((await headNow(w)).unproven).toBeUndefined();
			await end();
			await syncs(a);
			expect(await titlesIn(w)).toContain("Supper");
			expect(await a.issues()).toEqual([]);
			expect(await (await w.fresh()).issues()).toEqual([]);
		});

		it.each(DOUBTS)(
			"a copy that goes back by itself waits and holds up nothing: %s",
			async (state) => {
				const w = await newWorld();
				const [a] = await w.phones(1);
				const end = await comesInto(state, w, a);
				await syncs(a);
				await w.backend.damage(redIn(w));
				await syncs(a);
				ok(await edit(w, a, "Dinner"));
				await syncs(a);
				const isHeadless = state === "headless";
				expect(await titlesIn(w)).toContain(isHeadless ? "Lunch" : "Dinner");
				expect(await inVault(w, redIn(w))).toMatchObject({
					version: 1,
					payload: { damaged: true },
				});
				// It is told of, as nobody knows when the doubt ends. Under a damaged head
				// it needs no word of its own: it goes with that one.
				const own = isHeadless ? [] : ["altered"];
				expect(await kinds(a)).toEqual([...own, ...SAYS[state]].sort());
				await end();
				await syncs(a);
				expect(await titlesIn(w)).toContain("Dinner");
				expect(await inVault(w, redIn(w))).toMatchObject({
					version: 2,
					payload: { row: { name: "red" } },
				});
				expect(await a.issues()).toEqual([]);
			},
		);

		it("a copy that was about to go back when the doubt came is listed then, and goes by itself when that is over", async () => {
			for (const state of ["all_there", "some_missing"] as const) {
				const w = await newWorld();
				const [a] = await w.phones(1);
				a.faults.writes = async () => {
					throw new Error("offline");
				};
				await w.backend.damage(redIn(w));
				await syncs(a);
				// Its good copy is shown, and nobody need know.
				expect(await a.issues(), state).toEqual([]);
				const end = await comesInto(state, w, a);
				a.faults.writes = undefined;
				await syncs(a);
				expect(await kinds(a), state).toEqual(
					["altered", ...SAYS[state]].sort(),
				);
				expect(await about(a, redIn(w)), state).toMatchObject({
					discarding: state === "all_there" ? "puts_back" : "refused",
				});
				expect((await inVault(w, redIn(w))).version, state).toBe(1);
				await end();
				await syncs(a);
				expect((await inVault(w, redIn(w))).version, state).toBe(2);
				expect(await a.issues(), state).toEqual([]);
			}
		});

		it("a copy the person lets go back: with the mark when every record is there, refused when one is missing", async () => {
			for (const state of ["all_there", "some_missing"] as const) {
				const w = await newWorld();
				const [a, b] = await w.phones(2);
				await comesInto(state, w, a);
				await w.backend.damage(redIn(w));
				await syncs(a);
				expect((await headNow(w)).unproven).toBeUndefined();
				if (state === "some_missing") {
					expect(await about(a, redIn(w))).toMatchObject({
						discarding: "refused",
					});
					await expect(a.discard(redIn(w))).rejects.toThrow(DiscardRefused);
					ok(await edit(w, a, "Dinner"));
					await syncs(a);
					expect(await titlesIn(w)).toContain("Dinner");
					expect((await inVault(w, redIn(w))).version).toBe(1);
					continue;
				}
				expect(await about(a, redIn(w))).toMatchObject({
					discarding: "puts_back",
				});
				const over = (await w.pulled()).find(({ id }) => id === headIn(w));
				await a.discard(redIn(w));
				await syncs(a);
				expect(await inVault(w, redIn(w))).toMatchObject({
					version: 2,
					payload: { row: { name: "red" } },
				});
				// The head says which one it went over, and the vault adds up again.
				const nonce = Buffer.from(over?.ciphertext ?? "", "base64url");
				expect((await headNow(w)).unproven).toBe(
					nonce.subarray(18, 42).toString("base64url"),
				);
				expect(await a.issues()).toEqual([]);
				// Every later head keeps it, whoever writes that, and it stands in no receipt.
				await syncs(b);
				ok(await edit(w, b, "Dinner"));
				await syncs(b);
				await syncs(a);
				expect((await headNow(w)).unproven).toBeTruthy();
				for (const phone of [a, b]) {
					expect(await phone.store.period.owed()).toContain(headIn(w));
					expect(await phone.store.period.receiptFor()).toBeNull();
					expect(await phone.store.isPartial()).toBe(true);
				}
				// It closes no month and stops no write: only something may be missing.
				const late = await w.fresh();
				expect(await late.store.isUnsure()).toBe(false);
			}
		});

		it("a record nobody has is given up when every other one is there, and the head gets the mark", async () => {
			const w = await newWorld();
			const [a] = await w.phones(1);
			await rename(a, w.id.red, "Rojo");
			await a.sync();
			await w.backend.damage(redIn(w), { nonce: true });
			const late = await w.fresh();
			await syncs(late);
			expect(await kinds(late)).toEqual(["altered", "withheld"]);
			expect(await about(late, redIn(w))).toMatchObject({
				discarding: "gives_up",
			});
			await late.discard(redIn(w));
			await syncs(late);
			expect(await late.issues()).toEqual([]);
			expect((await inVault(w, redIn(w))).payload).toMatchObject({
				givenUp: true,
			});
			expect((await headNow(w)).unproven).toBeTruthy();
			// Whoever has it puts it back, and the mark stays.
			await syncs(a);
			expect((await inVault(w, redIn(w))).payload).toMatchObject({
				row: { name: "Rojo" },
			});
			expect(await a.store.period.owed()).toEqual([headIn(w)]);
		});

		/** A is asked about the balance of Cash: an older copy of it went back. */
		async function askedOn(w: World, a: Phone, b: Phone) {
			await buy(w, b, "Taxi");
			await b.sync();
			await w.backend.damage(cashIn(w));
			await syncs(a);
			expect((await inVault(w, cashIn(w))).payload.check).toBe(true);
		}
		const isRight = async (a: Phone) => {
			const asked = (await a.issues()).find((i) => i.kind === "check_balance");
			return a.discard(asked?.id ?? "");
		};

		it.each(DOUBTS)("It's right, said before the doubt: %s", async (state) => {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			await askedOn(w, a, b);
			a.faults.writes = async () => {
				throw new Error("offline");
			};
			expect(await isRight(a)).toBe("done");
			await a.sync();
			const end = await comesInto(state, w, a);
			await syncs(a);
			a.faults.writes = undefined;
			ok(await edit(w, a, "Dinner"));
			await syncs(a);
			const isHeadless = state === "headless";
			expect((await inVault(w, cashIn(w))).payload.check).toBe(
				isHeadless ? true : undefined,
			);
			expect(await titlesIn(w)).toContain(isHeadless ? "Lunch" : "Dinner");
			await end();
			await syncs(a);
			expect((await inVault(w, cashIn(w))).payload.check).toBeUndefined();
			expect(await titlesIn(w)).toContain("Dinner");
			expect(await a.issues()).toEqual([]);
		});

		it("It's right, said of the entries before a restore, is taken back by it, and the person is asked again", async () => {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			await askedOn(w, a, b);
			const backup = await w.pulled();
			a.faults.writes = async () => {
				throw new Error("offline");
			};
			expect(await isRight(a)).toBe("done");
			// The account is as it was, and nobody knows of its entries.
			await w.restore(backup);
			await a.sync();
			a.faults.writes = undefined;
			await syncs(a);
			expect((await inVault(w, cashIn(w))).payload.check).toBe(true);
			expect(await kinds(a)).toContain("check_balance");
		});

		it.each(DOUBTS)(
			"It's right, said in doubt, is refused: %s",
			async (state) => {
				const w = await newWorld();
				const [a, b] = await w.phones(2);
				await askedOn(w, a, b);
				await comesInto(state, w, a);
				await syncs(a);
				await expect(isRight(a)).rejects.toThrow(DiscardRefused);
				await syncs(a);
				expect((await inVault(w, cashIn(w))).payload.check).toBe(true);
			},
		);

		it.each(DOUBTS)(
			"a rewrite this phone thinks of by itself waits, and holds up nothing: %s",
			async (state) => {
				const w = await newWorld();
				const [a, b] = await w.phones(2);
				// B has the newest copy of Cash and sleeps. An older one goes back, the
				// person says that it is right, and somebody spends from it.
				await askedOn(w, a, b);
				await isRight(a);
				await a.sync();
				await buy(w, a, "Tea");
				await a.sync();
				const before = await inVault(w, cashIn(w));
				expect(before.payload).toMatchObject({ mended: { gap: [1, 2] } });
				const end = await comesInto(state, w, b);
				ok(await edit(w, b, "Dinner"));
				await syncs(b);
				// B knows that the gap is closed and that the balance is not right.
				const isHeadless = state === "headless";
				expect(await inVault(w, cashIn(w))).toEqual(before);
				expect(await titlesIn(w)).toContain(isHeadless ? "Lunch" : "Dinner");
				await end();
				await syncs(b);
				const { payload } = await inVault(w, cashIn(w));
				expect(payload.check).toBe(true);
				expect(payload.mended).toEqual({ from: 1, at: 3 });
				expect(await titlesIn(w)).toContain("Dinner");
			},
		);

		it.each(DOUBTS)(
			"a change of a record whose newer copy still has to go back: %s",
			async (state) => {
				const w = await newWorld();
				const [a, b] = await w.phones(2);
				ok(await edit(w, b, "Brunch"));
				await b.sync();
				await w.backend.damage(lunchIn(w));
				await syncs(a);
				expect(await titlesIn(w)).toContain("Lunch");
				const end = await comesInto(state, w, b);
				await syncs(b);
				// B shows its own, which is not in the vault yet.
				const outcome = await edit(w, b, "Dinner");
				const later = await buy(w, b, "Later");
				await syncs(b);
				expect(later).toBeTruthy();
				const isHeadless = state === "headless";
				expect(outcome).toMatchObject(
					isHeadless
						? { ok: true }
						: { ok: false, error: { code: "record_unreadable" } },
				);
				const now = await titlesIn(w);
				expect(now).toContain("Lunch");
				expect(now.includes("Later")).toBe(!isHeadless);
				await end();
				await syncs(b);
				expect(await titlesIn(w)).toEqual(
					expect.arrayContaining([isHeadless ? "Dinner" : "Brunch", "Later"]),
				);
			},
		);
	});

	describe("what the sum over the sealings proves", () => {
		it("many damaged records whose nonces are left accuse nobody, whatever became of their numbers", async () => {
			const w = await newWorld();
			const [a] = await w.phones(1);
			for (let n = 0; n < 4; n++) await buy(w, a, `T${n}`);
			await a.sync();
			const ids = (await w.pulled())
				.map(({ id }) => id)
				.filter((id) => id !== headIn(w));
			const hurt = ids.slice(0, 14);
			expect(hurt).toHaveLength(14);
			for (const [n, id] of hurt.entries())
				for (let times = 0; times <= n % 3; times++)
					await w.backend.damage(id, n % 3 ? { raised: true } : {});
			const late = await w.fresh();
			await syncs(late);
			expect(await kinds(late)).toEqual(hurt.map(() => "altered"));
			await syncs(a);
			expect(await a.issues()).toEqual([]);
			await syncs(late);
			expect(await late.issues()).toEqual([]);
			expect(await late.rows()).toEqual(await a.rows());
			// All of it went back exactly as it was: nothing is owed.
			for (const phone of [a, late])
				expect(await phone.store.period.receiptFor()).not.toBeNull();
		});

		it.each([
			["a swapped record", "swap"],
			["a hidden record", "hide"],
		] as const)(
			"%s beside damaged ones is not explained away by them",
			async (_, how) => {
				const w = await newWorld();
				const [a] = await w.phones(1);
				let refused = "";
				ok(await edit(w, a, "Refused"));
				a.faults.writes = async ({ writes }) => {
					a.faults.writes = undefined;
					refused = writes.find(({ id }) => id === lunchIn(w))
						?.ciphertext as string;
					throw Object.assign(new Error("down"), { status: 503 });
				};
				await a.sync();
				ok(await edit(w, a, "Dinner"));
				await a.sync();
				for (const id of [redIn(w), blueIn(w), cashIn(w)])
					await w.backend.damage(id);
				const late = w.phone();
				late.faults.changes = async (q) => {
					const page = await w.vault.changes(q);
					const records = page.records.flatMap((r) =>
						r.id !== lunchIn(w)
							? [r]
							: how === "hide"
								? []
								: [{ ...r, ciphertext: refused }],
					);
					return { ...page, records };
				};
				await late.restart();
				await syncs(late);
				expect(refused).toBeTruthy();
				expect(await kinds(late)).toEqual([
					"altered",
					"altered",
					"altered",
					"withheld",
				]);
				expect(await late.store.period.receiptFor()).toBeNull();
			},
		);

		it("a phone that has the damaged record in that very sealing finds that nothing is missing, also when its nonce or its number is gone", async () => {
			const HOW: Damage[] = [
				{},
				{ raised: true },
				{ nonce: true },
				{ nonce: true, raised: true },
			];
			for (const how of HOW) {
				const name = JSON.stringify(how);
				const w = await newWorld();
				const [a] = await w.phones(1);
				ok(await edit(w, a, "Dinner"));
				await a.sync();
				await w.backend.damage(lunchIn(w), how);
				await syncs(a);
				expect(await a.issues(), name).toEqual([]);
				expect(await titlesIn(w), name).toContain("Dinner");
				expect((await headNow(w)).unproven, name).toBeUndefined();
				expect(await a.store.period.receiptFor(), name).not.toBeNull();
				expect(await (await w.fresh()).issues(), name).toEqual([]);
			}
		});

		it("the gap of an older copy that went back closes with the sealing that was damaged, though its number was raised", async () => {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			ok(await edit(w, b, "Dinner"));
			await b.sync();
			await w.backend.damage(lunchIn(w), { raised: true });
			await syncs(a);
			expect((await inVault(w, lunchIn(w))).payload).toMatchObject({
				row: { title: "Lunch" },
				mended: { gap: [1, 3], over: expect.stringMatching(/^.{32}$/) },
			});
			expect(await a.store.period.owed()).toEqual([lunchIn(w)]);
			// Written on top, B's newer copy or a change somebody made meanwhile.
			for (const phone of [b, a, b]) await syncs(phone);
			expect(await titlesIn(w)).toContain("Dinner");
			for (const phone of [a, b]) {
				expect(await phone.issues()).toEqual([]);
				expect(await phone.store.period.owed()).toEqual([]);
				expect(await phone.store.period.receiptFor()).not.toBeNull();
			}
		});

		it("the same when somebody changed the older copy meanwhile", async () => {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			ok(await edit(w, b, "Dinner"));
			await b.sync();
			await w.backend.damage(lunchIn(w), { raised: true });
			await syncs(a);
			ok(await edit(w, a, "Supper"));
			await syncs(a);
			expect(await a.store.period.owed()).toEqual([lunchIn(w)]);
			for (const phone of [b, a]) await syncs(phone);
			expect(await titlesIn(w)).toContain("Supper");
			expect(await a.store.period.owed()).toEqual([]);
		});

		it("an exact copy of a damaged head leaves no mark, by its sealing or by the records it counts", async () => {
			for (const how of [{}, { nonce: true }] as const) {
				const w = await newWorld();
				const [a] = await w.phones(1);
				ok(await edit(w, a, "Dinner"));
				await a.sync();
				await w.backend.damage(headIn(w), how);
				await syncs(a);
				await a.discard(headIn(w));
				await syncs(a);
				const name = JSON.stringify(how);
				expect((await headNow(w)).unproven, name).toBeUndefined();
				expect(await a.store.period.receiptFor(), name).not.toBeNull();
			}
		});

		it("an exact copy of a damaged head goes back as it was also when a record is held back: the difference stays, and no mark hides it", async () => {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			const hidden = await buy(w, b, "Hidden", { accountId: null });
			await b.sync();
			hides(w, a, recordOf(w, "Expense", hidden));
			await syncs(a);
			expect(await kinds(a)).toEqual(["withheld"]);
			await w.backend.damage(headIn(w));
			await syncs(a);
			await a.discard(headIn(w));
			await syncs(a);
			expect((await headNow(w)).unproven).toBeUndefined();
			expect(await kinds(a)).toEqual(["withheld"]);
			await syncs(b);
			expect(await b.issues()).toEqual([]);
			expect(await b.store.period.receiptFor()).not.toBeNull();
		});

		it("a head that is gone is made again without the mark only where the records are the ones this phone's copy counts", async () => {
			for (const isExact of [true, false]) {
				const w = await newWorld();
				const [a] = await w.phones(1);
				const gone = [headIn(w), ...(isExact ? [] : [lunchIn(w)])];
				await w.restore(
					(await w.pulled()).filter(({ id }) => !gone.includes(id)),
				);
				await syncs(a, 4);
				// Of another one the person says so first (head-gone.ts).
				if (!isExact) await a.discard(headIn(w));
				await syncs(a, 2);
				const { unproven, seals } = await headNow(w);
				expect(seals, String(isExact)).toBeTruthy();
				expect(unproven, String(isExact)).toBe(isExact ? undefined : "");
			}
		});

		it("an older copy of a damaged head leaves the mark, without the name that only the server gave", async () => {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			ok(await edit(w, b, "Dinner"));
			await b.sync();
			await w.backend.damage(headIn(w));
			await syncs(a);
			await a.discard(headIn(w));
			await syncs(a);
			expect((await headNow(w)).unproven).toBe("");
			// It is listed for good: nobody can take it off.
			const mark = { id: headIn(w), kind: "unproven" } as const;
			expect(await a.store.issues()).toContainEqual({
				...{ ...mark, discarding: "refused", mayLeave: true },
			});
			await expect(a.store.discard(mark.id, mark.kind)).rejects.toMatchObject({
				name: "DiscardRefused",
			});
			// It closes nothing: the records are all there, and nobody vouches for them.
			await syncs(b);
			expect((await headNow(w)).unproven).toBe("");
			expect(await b.issues()).toEqual([]);
			expect(await b.store.period.owed()).toContain(headIn(w));
		});
	});

	describe("the label of the period", () => {
		/** The vault, and the record of Lunch that an earlier period had in the same place and version. */
		async function withOld(w: World) {
			await w.upload();
			const old = (await w.pulled()).find(({ id }) => id === lunchIn(w));
			const vault = await w.pulled();
			await w.restore([]);
			await w.upload();
			return { old: old?.ciphertext as string, earlier: vault };
		}
		const gives = (w: World, phone: Phone, ciphertext: string) => {
			phone.faults.changes = async (q) => {
				const page = await w.vault.changes(q);
				const records = page.records.map((r) =>
					r.id === lunchIn(w) ? { ...r, ciphertext } : r,
				);
				return { ...page, records };
			};
		};
		const lunchOn = (w: World, phone: Phone) =>
			phone
				.read<{ title: string }>("expenses.get", { id: w.id.lunch })
				.then(({ title }) => title)
				.catch((error: Error) => error.message);

		it("a new phone names the record of an earlier period, and shows nothing of it", async () => {
			const w = await newWorld();
			const { old } = await withOld(w);
			const phone = w.phone();
			gives(w, phone, old);
			await phone.restart();
			await syncs(phone, 2);
			expect(await kinds(phone)).toEqual(["altered", "withheld"]);
			expect(await about(phone, lunchIn(w))).toMatchObject({
				kind: "altered",
			});
			expect(await lunchOn(w, phone)).toBe("not_found");
			expect(await phone.store.period.receiptFor()).toBeNull();
			// Given the true one, it is over.
			phone.faults.changes = undefined;
			await phone.retry(headIn(w));
			await syncs(phone);
			expect(await phone.issues()).toEqual([]);
			expect(await lunchOn(w, phone)).toBe("Lunch");
		});

		it("a phone that was in the period names it at its first look, and goes on with its own copy", async () => {
			const w = await newWorld();
			const { old } = await withOld(w);
			for (const isCleared of [false, true]) {
				const phone = await w.fresh();
				gives(w, phone, old);
				phone.faults.writes = async () => {
					throw new Error("offline");
				};
				if (isCleared) await phone.wipeCache();
				// The cursor is not known any more, so it looks at all of it.
				await w.restore(await w.pulled());
				await phone.sync();
				const name = String(isCleared);
				expect(await kinds(phone), name).toEqual(
					isCleared ? ["altered", "withheld"] : [],
				);
				expect(await lunchOn(w, phone), name).toBe(
					isCleared ? "not_found" : "Lunch",
				);
			}
		});

		it("a phone that knows no period writes nothing, and makes none up", async () => {
			const w = await newWorld();
			await w.upload();
			// No app ever sealed such a head.
			await w.put({}, { period: null });
			const phone = await w.fresh();
			const before = await w.pulled();
			ok(await edit(w, phone, "Dinner"));
			await expect(phone.sync()).rejects.toThrow("No period to write in");
			expect(await w.pulled()).toEqual(before);
			expect(await phone.kept()).toHaveLength(1);
		});

		it("a server restored to an earlier period calls no row altered, not on the way to the head either", async () => {
			const w = await newWorld();
			const { earlier } = await withOld(w);
			for (const isCleared of [false, true]) {
				const phone = await w.fresh();
				const now = await w.pulled();
				const head = earlier.filter(({ id }) => id === headIn(w));
				const rows = earlier.filter(({ id }) => id !== headIn(w));
				w.backend.pageSize = 2;
				if (isCleared) await phone.wipeCache();
				await w.restore([...rows, ...head]);
				const said: unknown[] = [];
				const { changes } = w.vault;
				phone.faults.changes = async (q) => {
					said.push(...(await phone.issues()));
					return changes(q);
				};
				for (let n = 0; n < 2; n++) {
					expect(await phone.sync()).toMatchObject({ otherPeriod: true });
					said.push(...(await phone.issues()));
				}
				expect(said, String(isCleared)).toEqual([]);
				w.backend.pageSize = 50;
				await w.restore(now);
				await syncs(phone);
				expect(await phone.issues(), String(isCleared)).toEqual([]);
				expect(await lunchOn(w, phone)).toBe("Lunch");
			}
		});
	});

	describe("the server's copy taken in a vault that is not proven", () => {
		/** A restore took an expense and an edit, and what is left of Lunch lost its nonce. */
		async function halfRestored(w: World, a: Phone) {
			const backup = await w.pulled();
			const mine = await buy(w, a, "Mine");
			ok(await edit(w, a, "Dinner"));
			await a.sync();
			await w.restore(backup);
			await w.backend.damage(lunchIn(w), { nonce: true });
			await syncs(a);
			return recordOf(w, "Expense", mine);
		}
		const lostOn = async (phone: Phone) =>
			(await phone.issues()).flatMap((issue) =>
				issue.kind === "set_aside"
					? issue.rows.flatMap(({ table, mine }) =>
							table === "Expense" ? [String(mine?.title)] : [],
						)
					: [],
			);

		it("one tap on a line loses nothing: what the server lacks of that very record is listed by its name", async () => {
			const w = await newWorld();
			const [a] = await w.phones(1);
			const mine = await halfRestored(w, a);
			expect(await about(a, mine)).toMatchObject({
				kind: "missing",
				discarding: "takes_servers",
			});
			await a.discard(mine);
			await syncs(a);
			expect(await lostOn(a)).toContain("Mine");
			// And it can be kept.
			const choice = (await a.issues()).find(
				(issue) =>
					issue.kind === "set_aside" &&
					issue.rows.some((row) => row.mine?.title === "Mine"),
			);
			ok(await a.retry(choice?.id ?? ""));
			await syncs(a);
			expect(await titlesIn(w)).toContain("Mine");
		});

		it("the head says that the person may leave it, and only while nothing proves the records", async () => {
			const w = await newWorld();
			const [a] = await w.phones(1);
			const mine = await halfRestored(w, a);
			expect(await about(a, headIn(w))).toMatchObject({
				kind: "older",
				mayLeave: true,
			});
			expect(await about(a, mine)).not.toHaveProperty("mayLeave");
			// An older vault that adds up is only that: older.
			const other = await newWorld();
			const [b] = await other.phones(1);
			const backup = await other.pulled();
			ok(await edit(other, b, "Dinner"));
			await b.sync();
			await other.restore(backup);
			await b.wipeCache();
			await syncs(b);
			expect(await about(b, headIn(other))).toMatchObject({ kind: "older" });
			expect(await about(b, headIn(other))).not.toHaveProperty("mayLeave");
		});
	});
}
