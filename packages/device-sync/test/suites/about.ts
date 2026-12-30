/**
 * A later app may say something of a record under `about` (src/records.ts). No app
 * of today reads it, and each carries it on: whoever writes the record next takes
 * the one the server's version has, and a copy that goes back brings its own.
 */
import { expect, it } from "vitest";
import { confirmedIn } from "../../src";
import { headId, openWire, type Payload, recordId } from "../../src/records";
import { spend } from "../ledger";
import { type NewWorld, ok, type Phone, p, type World } from "../world";

const lunchIn = (w: World) => recordId(p, w.keys, "Expense", w.id.lunch);
const cashIn = (w: World) => recordId(p, w.keys, "AssetAccount", w.id.cash);
const syncs = async (phone: Phone, times = 3) => {
	for (let n = 0; n < times; n++) await phone.sync();
};
const edit = async (w: World, phone: Phone, title: string) =>
	ok(
		await phone.do("expenses.update", {
			...{ id: w.id.lunch, title, amount: "12.5" },
			...{ currency: "ARS", date: "2026-12-23" },
		}),
	);
async function payloadOf(w: World, id: string): Promise<Payload> {
	const wire = (await w.pulled()).find((r) => r.id === id);
	const opened = wire && openWire(p, w.keys, wire);
	return opened && "payload" in opened ? opened.payload : {};
}
/** A later app writes the record as it is, with this note. */
async function note(w: World, id: string, by: string) {
	await w.put({ [id]: { ...(await payloadOf(w, id)), about: { by } } });
}
const noteOn = async (w: World, id: string) =>
	((await payloadOf(w, id)).about as { by?: string } | undefined)?.by;

export function aboutSuite(newWorld: NewWorld) {
	it("notes stay through an edit, two in one upload, a deletion and the undo of either, and are nobody's news", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const id = lunchIn(w);
		await note(w, id, "X");
		for (const phone of [a, b]) {
			await syncs(phone);
			expect(await phone.issues()).toEqual([]);
		}
		await edit(w, a, "Dinner");
		await a.sync();
		expect(await noteOn(w, id)).toBe("X");
		await edit(w, a, "Supper");
		await edit(w, a, "Brunch");
		await a.sync();
		expect(await payloadOf(w, id)).toMatchObject({
			row: { title: "Brunch" },
			about: { by: "X" },
		});
		const { undo } = ok<{ undo: string }>(
			await a.do("expenses.delete", { params: { id: w.id.lunch } }),
		);
		await a.sync();
		expect(await payloadOf(w, id)).toMatchObject({
			deleted: true,
			about: { by: "X" },
		});
		ok(await a.do("expenses.undo", { token: undo }));
		await a.sync();
		expect(await payloadOf(w, id)).toMatchObject({
			row: { title: "Brunch" },
			about: { by: "X" },
		});
		// Deleted and taken back in one upload as well.
		await b.sync();
		const again = ok<{ undo: string }>(
			await b.do("expenses.delete", { params: { id: w.id.lunch } }),
		);
		ok(await b.do("expenses.undo", { token: again.undo }));
		await edit(w, b, "Tea");
		await b.sync();
		expect(await noteOn(w, id)).toBe("X");
	});

	it("another note under the same row replaces nothing that anybody is asked about, and the next writer carries the newer one", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const id = lunchIn(w);
		await note(w, id, "X");
		await a.sync();
		const before = await a.issues();
		await note(w, id, "Y");
		await syncs(a);
		expect(await a.issues()).toEqual(before);
		await edit(w, a, "Dinner");
		await a.sync();
		expect(await noteOn(w, id)).toBe("Y");
	});

	it("a note that changed under the very version this phone holds is the server's: after a restore the number is used again", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const id = lunchIn(w);
		const backup = await w.pulled();
		await note(w, id, "X");
		await a.sync();
		await w.restore(backup);
		await note(w, id, "Y");
		await syncs(a);
		expect(await a.issues()).toEqual([]);
		await edit(w, a, "Dinner");
		await syncs(a);
		expect(await noteOn(w, id)).toBe("Y");
	});

	it("a Keep and its undo, over a row or its deletion, carry the server's and never the one of the choice", async () => {
		for (const isDeleted of [false, true]) {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			const id = lunchIn(w);
			await note(w, id, "server's");
			await b.sync();
			if (isDeleted) {
				ok(await b.do("expenses.delete", { params: { id: w.id.lunch } }));
				await b.sync();
			}
			const backup = await w.pulled();
			await w.put({
				[id]: {
					table: "Expense",
					row: w.rows.find((r) => r.row.id === w.id.lunch)?.row as Payload,
					about: { by: "choice's" },
				},
			});
			await a.sync();
			await edit(w, a, "Dinner");
			await a.sync();
			await w.restore(backup);
			await syncs(a);
			const choice = (await a.issues()).find(
				({ kind }) => kind === "set_aside",
			);
			const { undo } = ok<{ undo: string }>(await a.retry(choice?.id ?? ""));
			await syncs(a);
			const name = String(isDeleted);
			expect(await payloadOf(w, id), name).toMatchObject({
				row: { title: "Dinner" },
				about: { by: "server's" },
			});
			const back = w.action("x", { token: undo });
			ok(await a.store.write({ ...back, route: ["sync", "undo"] }));
			await syncs(a);
			expect((await payloadOf(w, id)).deleted === true, name).toBe(isDeleted);
			expect(await noteOn(w, id), name).toBe("server's");
		}
	});

	it("a copy that goes back brings its own, exact or older; a record that is given up has none", async () => {
		for (const how of ["exact", "older", "given up"] as const) {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			const id = lunchIn(w);
			await note(w, id, "X");
			for (const phone of [a, b]) await phone.sync();
			await note(w, id, "Y");
			if (how === "exact") await a.sync();
			await w.backend.damage(id);
			const phone = how === "given up" ? await w.fresh() : a;
			await syncs(phone);
			if (how === "given up") {
				await phone.discard(id);
				await syncs(phone);
			}
			const left = { exact: "Y", older: "X", "given up": undefined };
			expect(await noteOn(w, id), how).toBe(left[how]);
			expect((await payloadOf(w, id)).mended, how).toBeTruthy();
		}
	});

	it("a leg that goes with its deleted entry keeps its own note, and the word on a balance the account's", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const { expense } = ok<{ expense: { id: string } }>(
			await a.do("expenses.create", spend(w, "Taxi", "100")),
		);
		await a.sync();
		const [leg = ""] =
			Object.entries(await a.rows()).find(
				([, r]) => r.row.expenseId === expense.id,
			) ?? [];
		await note(w, leg, "leg's");
		await note(w, cashIn(w), "account's");
		for (const phone of [a, b]) await phone.sync();
		// Nobody can read the leg while its expense goes.
		await w.backend.damage(leg);
		const late = await w.fresh();
		await late.discard(leg);
		await late.sync();
		ok(await late.do("expenses.delete", { params: { id: expense.id } }));
		await late.sync();
		expect(await noteOn(w, leg)).toBeUndefined();
		await syncs(a);
		expect(await payloadOf(w, leg)).toMatchObject({
			...{ deleted: true, check: true },
			about: { by: "leg's" },
		});
		expect(await payloadOf(w, cashIn(w))).toMatchObject({
			check: true,
			about: { by: "account's" },
		});
		const asked = (await a.issues()).find((i) => i.kind === "check_balance");
		expect(await a.discard(asked?.id ?? "")).toBe("done");
		await syncs(a);
		const { check, about } = await payloadOf(w, cashIn(w));
		expect([check, about]).toEqual([undefined, { by: "account's" }]);
	});

	it("a gap that closes leaves the note of the change it is closed on", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const id = lunchIn(w);
		await note(w, id, "old");
		await a.sync();
		await note(w, id, "newest");
		await b.sync();
		await w.backend.damage(id);
		await syncs(a);
		await edit(w, a, "Dinner");
		await syncs(a);
		await note(w, id, "since");
		expect(await a.store.period.owed()).toEqual([id]);
		await syncs(b);
		await syncs(a);
		expect(await a.store.period.owed()).toEqual([]);
		expect(await noteOn(w, id)).toBe("since");
	});

	it("no row leaves the vault with a note, nor with anything else its record says", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		await note(w, lunchIn(w), "X");
		await edit(w, a, "Dinner");
		await syncs(a);
		const { rows } = await confirmedIn(w.baseHost, a.cache());
		expect(rows.length).toBeGreaterThan(5);
		for (const one of rows) expect(Object.keys(one)).toEqual(["table", "row"]);
	});

	it("each record but the head carries the label of its period, and names what its writer had seen", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const seenOf = async () => {
			const wire = (await w.pulled()).find((r) => r.id === lunchIn(w));
			const opened = wire && openWire(p, w.keys, wire);
			return opened && "seen" in opened ? opened.seen : null;
		};
		expect(await seenOf()).toEqual([]);
		for (const [n, phone] of [a, b, a].entries()) {
			await phone.sync();
			await edit(w, phone, `T${n}`);
			await phone.sync();
		}
		const seen = await seenOf();
		expect(seen?.map((pair) => pair.split(":")[0])).toEqual(["3", "2", "1"]);
		// A new record names none.
		const made = ok<{ expense: { id: string } }>(
			await a.do("expenses.create", spend(w, "New", "1")),
		);
		await a.sync();
		const id = recordId(p, w.keys, "Expense", made.expense.id);
		const wire = (await w.pulled()).find((r) => r.id === id);
		expect(wire && openWire(p, w.keys, wire)).toMatchObject({ seen: [] });
		expect((await w.pulled()).some((r) => r.id === headId(p, w.keys))).toBe(
			true,
		);
	});
}
