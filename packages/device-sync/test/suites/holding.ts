/**
 * Every state of what a phone holds (src/holding.ts), times every way in which
 * its rows go: what it held is then among the server's rows, listed, or still
 * held. The random rounds (storm-ends.ts) mix the same at random.
 */
import type { WireRecord } from "@retrospend/api-contract/protection-rows";
import { describe, expect, it } from "vitest";
import { openHeld } from "../../src/held";
import { type Holding, holdingOf, rowsHeld } from "../../src/holding";
import { onlyRead } from "../../src/lease";
import { newPeriod } from "../../src/period";
import { headId, recordId } from "../../src/records";
import type { Accepted, Receipt } from "../../src/types";
import { spend } from "../ledger";
import { type NewWorld, ok, type Phone, p, type World } from "../world";
import { choicesOn, endedByB, LACKED, rowsOf, YES } from "./end-period";

const WORD: Accepted = { word: true };
const heldOn = async (phone: Phone) => openHeld(onlyRead(phone.cache()));
const stateOf = async (phone: Phone) => holdingOf(await heldOn(phone));
/** The rows of the choices, as the phone's copies of them are told apart. */
const LOSSES = LACKED.flat();

interface Given extends Awaited<ReturnType<typeof endedByB>> {
	w: World;
	/** What the server has in the clear once protection is off, and the receipts it lists. */
	rows: WireRecord[];
	receipts: Receipt[];
}
/** The vault goes on in a new period, made of the server's rows. */
async function onAgain({ w, rows, receipts }: Given, keys: "same" | "new") {
	w.protection.receipts = [...receipts];
	if (keys === "new") await w.newKeySet();
	await w.restore([]);
	await w.upload(rows, newPeriod(p));
}
/** A phone with its cache cleared, whose first pull ends after the rows the server is about to lack: the rest, and the head, never come. */
async function cutOff({ w, a }: Pick<Given, "w" | "a">, whole = a) {
	const all = await w.pulled();
	const mine = await whole.rows();
	const lunch = recordId(p, w.keys, "Expense", w.id.lunch);
	const isMine = (id: string) =>
		id === lunch ||
		id === recordId(p, w.keys, "Category", w.id.red) ||
		mine[id]?.row.title === "Taxi" ||
		mine[id]?.table === "AccountLeg";
	const first = all.filter(({ id }) => isMine(id));
	const rest = all.filter(({ id }) => !isMine(id));
	await w.restore([...first, ...rest]);
	w.backend.pageSize = first.length;
	let calls = 0;
	a.faults.changes = async (q) => {
		if (calls++ > 0) throw new TypeError("Network request failed");
		return w.vault.changes(q);
	};
	await a.wipeCache();
	await a.sync();
	a.faults.changes = undefined;
}

/** How a phone comes to hold rows in that state. `hasPeriod`: a receipt can be read there. */
const STATES: Record<
	Holding,
	{ hasPeriod: boolean; make(g: Given): Promise<void> }
> = {
	nothing: { hasPeriod: true, make: ({ a }) => a.wipeCache() },
	whole: { hasPeriod: true, make: async () => {} },
	unsure: {
		hasPeriod: true,
		async make({ a }) {
			const [[key, text] = ["", "{}"]] = await a.cache().entries("feed");
			await a
				.cache()
				.commit(
					[[key, JSON.stringify({ ...JSON.parse(text), unsure: true })]],
					1_000_000,
				);
			await a.restart();
		},
	},
	headless: {
		hasPeriod: true,
		async make({ w, a }) {
			await w.backend.damage(headId(p, w.keys));
			await a.wipeCache();
			for (let n = 0; n < 3; n++) await a.sync();
			expect(await a.store.isUnsure()).toBe(true);
		},
	},
	cut_off: { hasPeriod: true, make: cutOff },
	waiting: {
		hasPeriod: false,
		async make(g) {
			await onAgain(g, "same");
			await g.a.sync();
			expect(await g.a.store.period.startOver(g.receipts, YES)).toBe(true);
			// Turned off once more, by a phone this one never heard of.
			const c = await g.w.fresh();
			g.receipts.push((await c.store.period.receiptFor()) as Receipt);
		},
	},
};
/** What of the losses this phone holds now, as a choice would say it. */
async function lossesHeld({ w }: Given, phone: Phone) {
	const held = [...rowsHeld(await heldOn(phone)).values()];
	const is = (table: string, test: (row: Record<string, unknown>) => boolean) =>
		held.some(
			(x) => x.p?.table === table && test((x.p.row ?? {}) as never) && x.p.row,
		);
	const isGone = held.some((x) => x.p?.deleted && x.p.id === w.id.red);
	return [
		is("AccountLeg", (r) => r.amount === "-100") && LOSSES[0],
		is("Expense", (r) => r.title === "Taxi") && LOSSES[1],
		is("Expense", (r) => r.title === "Rent") && LOSSES[2],
		isGone && LOSSES[3],
	].filter((x) => typeof x === "string");
}

/** The ways, each to the end of it. True: the rows went. */
const WAYS: Record<
	string,
	{ how: "receipt" | "word" | "any"; go(g: Given): Promise<void> }
> = {
	"off, by a receipt that lacks an upload": {
		how: "receipt",
		go: ({ a, rows, receipts }) => goOut(a, rows, receipts, YES),
	},
	"off, by the person's word": {
		how: "word",
		go: ({ a, rows, receipts }) => goOut(a, rows, receipts, WORD),
	},
	"off, on a phone whose keys are gone": {
		how: "any",
		async go({ a, rows, receipts }) {
			const isIn = (await a.store.period.known()) !== null;
			a.lock();
			await goOut(a, rows, receipts, isIn ? YES : WORD);
			a.unlock();
		},
	},
	"on again with the same keys, and over to it before a sync": {
		how: "receipt",
		go: (g) => goOver(g, "same", 0),
	},
	"on again with the same keys, and heard of by a sync": {
		how: "receipt",
		go: (g) => goOver(g, "same", 1),
	},
	"on again with the same keys, and heard of by a pull that is cut off and one that is not":
		{
			how: "receipt",
			async go(g) {
				g.w.backend.pageSize = 3;
				let calls = 0;
				g.a.faults.changes = async (q) => {
					if (calls++ > 1) throw new TypeError("Network request failed");
					return g.w.vault.changes(q);
				};
				await onAgain(g, "same");
				await g.a.sync();
				await g.a.restart();
				g.a.faults.changes = undefined;
				await goOver(g, null, 1);
			},
		},
	"on again with new keys, and over to it before a sync": {
		how: "receipt",
		go: (g) => goOver(g, "new", 0),
	},
	"on again with new keys, and heard of by a sync": {
		how: "receipt",
		go: (g) => goOver(g, "new", 1),
	},
	"on again twice with new keys, the second time before the first pull": {
		how: "receipt",
		async go(g) {
			await onAgain(g, "new");
			expect(await g.a.store.period.startOver(g.receipts, YES)).toBe(true);
			await onAgain(g, "new");
			for (let n = 0; n < 2; n++) await g.a.sync();
		},
	},
	"on again with new keys, in no period": {
		how: "word",
		async go(g) {
			await onAgain(g, "new");
			for (let n = 0; n < 2; n++) await g.a.sync();
		},
	},
};
async function goOut(
	a: Phone,
	rows: readonly WireRecord[],
	receipts: readonly Receipt[],
	how: Accepted,
) {
	const { period } = a.store;
	expect(await period.fits(receipts, how)).toBe(true);
	// Not before it was looked at.
	expect(await period.mayGo(receipts, how)).toBe(false);
	await period.keepBeside(rows, receipts, how);
	expect(await period.mayGo(receipts, how)).toBe(true);
	await a.wipeCache();
}
/** `keys` null: it is on again already. */
async function goOver(g: Given, keys: "same" | "new" | null, syncs: number) {
	if (keys) await onAgain(g, keys);
	for (let n = 0; n < syncs; n++) await g.a.sync();
	expect(await g.a.store.period.startOver(g.receipts, YES)).toBe(true);
	for (let n = 0; n < 2; n++) await g.a.sync();
}

export function holdingSuite(newWorld: NewWorld) {
	describe("what this phone holds is on the server's side, listed or still held", () => {
		const cases = Object.entries(STATES).flatMap(([state, { hasPeriod }]) =>
			Object.entries(WAYS)
				.filter(
					([, { how }]) => how === "any" || hasPeriod === (how !== "word"),
				)
				.map(([way]) => [state as Holding, way] as const),
		);
		it.each(cases)("%s: %s", async (state, way) => {
			const w = await newWorld();
			const { receipt, ...ended } = await endedByB(w);
			const g: Given = { ...ended, receipt, w, receipts: [receipt] };
			await STATES[state].make(g);
			expect(await stateOf(g.a)).toBe(state);
			const held = await lossesHeld(g, g.a);
			// All of it but where the cache is gone.
			expect(held).toEqual(state === "nothing" ? [] : LOSSES);
			await WAYS[way]?.go(g);
			expect(await lossesHeld(g, g.a)).toEqual([]);
			// Each once, and nothing that the server has.
			expect((await choicesOn(g.a)).flat().sort()).toEqual(held.sort());
		});

		it("a receipt that covers every upload is no proof of rows that no head accounts for", async () => {
			for (const [state, said] of [
				["nothing", "whole"],
				["whole", "whole"],
				["unsure", "incomplete"],
				// Its rows are the server's, and not its own.
				["cut_off", "whole"],
				["headless", "incomplete"],
			] as const) {
				const w = await newWorld();
				const { receipt: _, ...ended } = await endedByB(w);
				await ended.b.sync();
				const whole = (await ended.b.store.period.receiptFor()) as Receipt;
				const g = { ...ended, receipt: whole, w, receipts: [whole] };
				await STATES[state].make(g);
				expect(await g.a.store.period.read([whole]), state).toBe(said);
			}
		});

		it("half a first pull is not listed when the end covers every upload the phone knows of, or it knows of none", async () => {
			for (const way of [
				"off",
				"heard of by a sync",
				"over to it",
				"a new phone, other keys",
				"a new phone, off by the word",
				"its entry of the vault is gone",
			] as const) {
				const w = await newWorld();
				const { receipt: _, ...ended } = await endedByB(w);
				await ended.b.sync();
				const whole = (await ended.b.store.period.receiptFor()) as Receipt;
				// What only half a pull had by then: a taxi that was deleted since.
				const rows = (await rowsOf(w, ended.b)).filter(
					({ table, row }) => table !== "AccountLeg" && row.title !== "Taxi",
				);
				const isNew = way.startsWith("a new phone");
				const a = isNew ? w.phone() : ended.a;
				if (isNew) await a.restart();
				const g = { ...ended, a, w, rows, receipt: whole, receipts: [whole] };
				if (way === "its entry of the vault is gone")
					await a.actions.delete("vault");
				await cutOff({ ...g, a }, ended.a);
				expect(await stateOf(a), way).toBe("cut_off");
				expect((await lossesHeld(g, a)).length, way).toBeGreaterThan(1);
				const { period } = a.store;
				if (way === "off") {
					expect(await period.mayGo(g.receipts)).toBe(true);
					await period.keepBeside(rows, g.receipts);
				} else if (way.endsWith("word") || way.startsWith("its entry")) {
					await period.keepBeside(rows, g.receipts, WORD);
					expect(await period.mayGo(g.receipts, WORD)).toBe(true);
				} else {
					await onAgain(g, way === "a new phone, other keys" ? "new" : "same");
					if (way === "heard of by a sync") await a.sync();
					if (!isNew) expect(await period.startOver(g.receipts)).toBe(true);
					for (let n = 0; n < 2; n++) await a.sync();
					expect(await a.rows()).toEqual(await (await w.fresh()).rows());
				}
				expect(await choicesOn(a), way).toEqual([]);
			}
		});

		it("a server that is restored under half a first pull is no end of a period: nothing waits for one", async () => {
			const w = await newWorld();
			const { receipt, ...ended } = await endedByB(w);
			const g: Given = { ...ended, receipt, w, receipts: [receipt] };
			const backup = await w.pulled();
			await cutOff(g);
			await w.restore(backup);
			await g.a.sync();
			expect(await stateOf(g.a)).toBe("whole");
			expect(await choicesOn(g.a)).toEqual([]);
		});

		it("nothing goes while the server does not say whether the period ended", async () => {
			const w = await newWorld();
			const { receipt, ...ended } = await endedByB(w);
			const g: Given = { ...ended, receipt, w, receipts: [receipt] };
			await cutOff(g);
			await onAgain(g, "same");
			g.a.faults.noProtection = true;
			expect(await g.a.sync()).toMatchObject({ status: "offline" });
			expect(await lossesHeld(g, g.a)).toEqual(LOSSES);
			g.a.faults.noProtection = undefined;
			await goOver(g, null, 1);
			expect((await choicesOn(g.a)).flat().sort()).toEqual([...LOSSES].sort());
		});

		it("each loss is listed once: at the end, and again on the way over", async () => {
			for (const keys of ["same", "new"] as const) {
				const w = await newWorld();
				const { receipt, ...ended } = await endedByB(w);
				const g: Given = { ...ended, receipt, w, receipts: [receipt] };
				await g.a.store.period.keepBeside(g.rows, g.receipts);
				await goOver(g, keys, 1);
				expect(await choicesOn(g.a), keys).toEqual(LACKED);
			}
		});

		it("another content of a listed row is another loss, and so is one more column of it", async () => {
			const given = async () => {
				const w = await newWorld();
				const { receipt, ...ended } = await endedByB(w);
				return { ...ended, receipt, w, receipts: [receipt] };
			};
			const lunches = async (phone: Phone) =>
				(await choicesOn(phone)).flat().filter((x) => x.startsWith("edited"));
			// The server has less of the edit, or more of it, than when it was listed.
			for (const isLess of [true, false]) {
				const g = await given();
				const more = g.rows.map((r) =>
					r.row.id === g.w.id.lunch
						? { ...r, row: { ...r.row, amount: "900000" } }
						: r,
				) as WireRecord[];
				const both = [more, g.rows];
				for (const rows of isLess ? both : both.reverse())
					await g.a.store.period.keepBeside(rows, g.receipts);
				expect(await lunches(g.a)).toEqual([
					"edited Expense Rent (amount,title)",
				]);
			}
			const { a, w, rows, receipts } = await given();
			await a.store.period.keepBeside(rows, receipts);
			// What it holds of that row since is something else.
			const key = `record:${recordId(p, w.keys, "Expense", w.id.lunch)}`;
			const [[, text] = ["", "{}"]] = await a.cache().entries(key);
			const { p: had, ...held } = JSON.parse(text);
			const now = { ...had, row: { ...had.row, title: "Rent again" } };
			await a
				.cache()
				.commit([[key, JSON.stringify({ ...held, p: now })]], 1_000_000);
			await a.restart();
			await a.store.period.keepBeside(rows, receipts);
			expect((await lunches(a)).sort()).toEqual([
				"edited Expense Rent (amount,title)",
				"edited Expense Rent again (amount,title)",
			]);
		});

		it("a phone that has nothing but a record it could not read is not one that has nothing", async () => {
			const w = await newWorld();
			const { a, b } = await endedByB(w);
			await b.sync();
			const whole = (await b.store.period.receiptFor()) as Receipt;
			const records = await a.cache().entries("record:");
			const unread = JSON.stringify({ v: 0, s: 1, p: null, bad: "altered" });
			const [[feed, text] = ["", "{}"]] = await a.cache().entries("feed");
			const cut = JSON.stringify({ ...JSON.parse(text), unsure: true });
			await a
				.cache()
				.commit(
					[
						...records.map(([key], n): [string, string | null] => [
							key,
							n === 0 ? unread : null,
						]),
						[feed, cut],
					],
					1_000_000,
				);
			await a.restart();
			expect(await a.store.period.read([whole])).toBe("incomplete");
		});

		it("the person's word is enough on a phone in no period only, and with its keys not over a record it could not read", async () => {
			const w = await newWorld();
			const { a } = await endedByB(w);
			expect(await a.store.period.fits([], WORD)).toBe(false);
			const c = w.phone();
			await c.restart();
			expect(await c.store.period.fits([], WORD)).toBe(true);
			await w.backend.damage(headId(p, w.keys));
			await c.sync();
			await c.sync();
			expect(await c.store.isUnsure()).toBe(true);
			expect(await c.store.period.fits([], WORD)).toBe(false);
			c.lock();
			expect(await c.store.period.fits([], WORD)).toBe(true);
		});

		it("what the word was given for is held against the rows of that very end", async () => {
			const w = await newWorld();
			const { receipt, ...ended } = await endedByB(w);
			const g: Given = { ...ended, receipt, w, receipts: [receipt] };
			await STATES.waiting.make(g);
			const { period } = g.a.store;
			await period.keepBeside(g.rows, g.receipts, WORD);
			expect(await period.mayGo(g.receipts, WORD)).toBe(true);
			const later = { ...receipt, tag: newPeriod(p) };
			expect(await period.mayGo([...g.receipts, later], WORD)).toBe(false);
			expect(await period.mayGo(g.receipts, YES)).toBe(false);
			await expect(period.keepBeside(g.rows, g.receipts)).rejects.toThrow(
				"No receipt",
			);
		});
	});

	it("a deletion that was listed stays listed when protection is on again with new keys", async () => {
		const w = await newWorld();
		const { receipt, ...ended } = await endedByB(w);
		const g: Given = { ...ended, receipt, w, receipts: [receipt] };
		await goOut(g.a, g.rows, g.receipts, YES);
		await onAgain(g, "new");
		for (const key of ["action:", "batch:", "vault", "phone"])
			for (const [name] of await g.a.actions.entries(key))
				await g.a.actions.delete(name);
		await g.a.restart();
		for (let n = 0; n < 2; n++)
			expect(await g.a.sync()).toMatchObject({ status: "ok" });
		expect(await choicesOn(g.a)).toEqual(LACKED);
	});

	it("a picture that no account shows is not listed as lost, and one that is shown is", async () => {
		for (const isShown of [false, true]) {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			const at = "2026-12-24T12:00:00.000Z";
			const cash = w.rows.find(({ row }) => row.id === w.id.cash);
			await w.put({
				[recordId(p, w.keys, "AccountPicture", w.id.cash)]: {
					table: "AccountPicture",
					row: {
						accountId: w.id.cash,
						data: "AA==",
						mimeType: "image/png",
						updatedAt: at,
					},
				},
				...(isShown && {
					[recordId(p, w.keys, "AssetAccount", w.id.cash)]: {
						table: "AssetAccount",
						row: { ...cash?.row, iconKind: "IMAGE" } as never,
					},
				}),
			});
			for (const phone of [a, b]) await phone.sync();
			const receipt = (await b.store.period.receiptWithout()) as Receipt;
			const rows = (await rowsOf(w, b)).filter(
				({ table }) => table !== "AccountPicture",
			);
			await a.store.period.keepBeside(rows, [receipt]);
			const listed = (await a.issues()).flatMap((i) =>
				i.kind === "set_aside" ? i.rows.map(({ table }) => table) : [],
			);
			expect(listed).toEqual(isShown ? ["AccountPicture"] : []);
		}
	});

	it("a choice says that a period ended without it, also once it was kept and that was taken back; after a restore it says no such thing", async () => {
		const saysEnded = async (phone: Phone) =>
			(await phone.issues()).flatMap((i) =>
				i.kind === "set_aside" ? [i.ended === true] : [],
			);
		const given = async () => {
			const w = await newWorld();
			const { receipt, ...ended } = await endedByB(w);
			return { ...ended, receipt, w, receipts: [receipt] };
		};
		const off = await given();
		await off.a.store.period.keepBeside(off.rows, off.receipts);
		expect(await saysEnded(off.a)).toEqual([true, true, true]);

		const on = await given();
		await goOver(on, "same", 1);
		expect(await saysEnded(on.a)).toEqual([true, true, true]);
		const [{ id, kind } = { id: "", kind: "refused" as const }] =
			await on.a.issues();
		const { undo } = ok<{ undo: string }>(await on.a.store.retry(id, kind));
		await on.a.sync();
		expect(await saysEnded(on.a)).toEqual([true, true]);
		const back = { ...on.w.action("x", { token: undo }) };
		ok(await on.a.store.write({ ...back, route: ["sync", "undo"] }));
		expect(await saysEnded(on.a)).toEqual([true, true, true]);

		const w = await newWorld();
		const [a] = await w.phones(1);
		const backup = await w.pulled();
		ok(await a.do("expenses.create", spend(w, "Taxi", "100")));
		await a.sync();
		await w.restore(backup);
		await a.sync();
		expect(await saysEnded(a)).toEqual([false]);
	});

	it("a deleted leg that waits for an entry nobody can read counts as the leg it was", async () => {
		for (const way of ["out", "over"] as const) {
			const w = await newWorld();
			const { receipt, ...ended } = await endedByB(w);
			const g: Given = { ...ended, receipt, w, receipts: [receipt] };
			const { records } = await heldOn(g.a);
			const changed = [...records].flatMap(([id, held]): [string, string][] => {
				const { p: now } = held;
				const row = now?.row as { title?: string; id: string } | undefined;
				const key = `record:${id}`;
				if (row?.title === "Taxi")
					return [[key, JSON.stringify({ ...held, p: null, bad: "altered" })]];
				if (now?.table !== "AccountLeg" || !row || !now) return [];
				const gone = { table: "AccountLeg", id: row.id, deleted: true };
				const had = { v: held.v, p: now };
				return [[key, JSON.stringify({ ...held, p: gone, had })]];
			});
			expect(changed).toHaveLength(2);
			await g.a.cache().commit(changed, 1_000_000);
			await g.a.restart();
			if (way === "out") await goOut(g.a, g.rows, g.receipts, YES);
			else await goOver(g, "new", 0);
			expect((await choicesOn(g.a)).flat(), way).toContain(
				"added AccountLeg -100",
			);
		}
	});

	it("what was written since goes over as well", async () => {
		const w = await newWorld();
		const { receipt, ...ended } = await endedByB(w);
		const g: Given = { ...ended, receipt, w, receipts: [receipt] };
		ok(await g.a.do("expenses.create", spend(w, "Coffee", "3")));
		await STATES.waiting.make(g);
		await onAgain(g, "new");
		expect(await g.a.sync()).toMatchObject({ status: "ok", sent: 1 });
		expect(await choicesOn(g.a)).toEqual(LACKED);
	});
}
