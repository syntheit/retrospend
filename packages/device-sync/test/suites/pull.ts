/**
 * What a phone accepts from the vault: every record as it was sealed, none that
 * the server moved, changed, took back or forged, and a bad one never in the
 * way of the others.
 */
import type { VaultChangesDto } from "@retrospend/api-contract/vault";
import { encodeSealed, sealRecord, VAULT_ENTITIES } from "@retrospend/crypto";
import { expect, it } from "vitest";
import { pullPages } from "../../src/pull";
import { headId, recordId, sealWrite } from "../../src/records";
import {
	type NewWorld,
	ok,
	type Phone,
	p,
	type Vault,
	type World,
} from "../world";

const kinds = async (phone: Phone) =>
	(await phone.issues()).map((i) => i.kind).sort();
const title = async (phone: Phone, id: string) =>
	(await phone.read<{ title: string }>("expenses.get", { id })).title;
const rename = (id: string, name: string) => ({
	id,
	title: name,
	amount: "12.5",
	currency: "ARS",
	date: "2026-12-23",
});
/** The vault with its pages rewritten on the way to the phone. */
const pages =
	(
		{ vault }: World,
		change: (page: VaultChangesDto) => VaultChangesDto,
	): Vault["changes"] =>
	async (q) =>
		change(await vault.changes(q));
const places = (w: World) => ({
	lunch: recordId(p, w.keys, "Expense", w.id.lunch),
	rent: recordId(p, w.keys, "RecurringTemplate", w.id.rent),
	head: headId(p, w.keys),
});
/** Every record of the vault as the feed gives it. */
const all = async ({ vault }: World) =>
	(await pullPages({ vault }, undefined)).wires;

export function pullSuite(newWorld: NewWorld) {
	it("P10: a payload survives seal, upload, pull and open byte for byte, unknown fields included", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		// A newer app wrote a column and a payload field this one does not know.
		const { lunch } = places(w);
		const row = w.rows.find((r) => r.table === "Expense")?.row;
		const payload = {
			table: "Expense",
			row: {
				...row,
				title: 'é "q" \u{1f370}\n',
				mood: { deep: [1, null, "x"] },
			},
			madeBy: "newer",
		};
		await w.put({ [lunch]: payload }, { later: true });
		await a.sync();
		expect((await a.rows())[lunch]).toEqual(payload);

		// Its own edit carries them back.
		ok(await a.do("expenses.update", rename(w.id.lunch, "Cake")));
		expect(await a.sync()).toMatchObject({ status: "ok", sent: 1, issues: 0 });
		const seen = await (await w.fresh()).rows();
		expect(seen).toEqual(await a.rows());
		expect(seen[lunch]).toMatchObject({
			madeBy: "newer",
			row: { title: "Cake", mood: { deep: [1, null, "x"] } },
		});
	});

	it("P11: a record the server moved, swapped, altered or deleted is refused and listed", async () => {
		const w = await newWorld();
		await w.upload();
		const { lunch, rent } = places(w);
		const records = await all(w);
		const of = (id: string) => records.find((r) => r.id === id);
		const flip = (text: string) =>
			`${text.slice(0, 100)}${text[100] === "A" ? "B" : "A"}${text.slice(101)}`;
		const lies: Record<
			string,
			(r: VaultChangesDto["records"][number]) => object
		> = {
			swapped: () => ({ ciphertext: of(rent)?.ciphertext }),
			altered: (r) => ({ ciphertext: flip(r.ciphertext as string) }),
			renumbered: (r) => ({ version: r.version + 1 }),
			deleted: () => ({
				ciphertext: null,
				deletedAt: "2026-12-24T00:00:00.000Z",
			}),
		};
		for (const [name, lie] of Object.entries(lies)) {
			const phone = w.phone();
			phone.faults.changes = pages(w, (page) => ({
				...page,
				records: page.records.map((r) =>
					r.id === lunch ? { ...r, ...lie(r) } : r,
				),
			}));
			await phone.restart();
			await phone.sync();
			// A version nobody wrote does not add up either.
			expect(await kinds(phone), name).toEqual(
				name === "renumbered" ? ["altered", "withheld"] : ["altered"],
			);
			await expect(title(phone, w.id.lunch), name).rejects.toThrow("not_found");
			expect(Object.keys(await phone.rows()), name).toHaveLength(
				w.rows.length - 1,
			);
		}
	});

	it("P11: an authentic row sealed under another row's record id is refused", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const { lunch } = places(w);
		const other = { table: "Expense", id: w.id.rent, deleted: true };
		await w.put({ [lunch]: other });
		await a.sync();
		expect(await kinds(a)).toEqual(["altered"]);
		expect(await title(a, w.id.lunch)).toBe("Lunch");
	});

	it("P12: an older version of a record never replaces a newer one", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const { lunch, head } = places(w);
		const old = (await all(w)).filter((r) => r.id === lunch);
		ok(await a.do("expenses.update", rename(w.id.lunch, "Cake")));
		await a.sync();
		await b.sync();
		const now = await all(w);
		b.faults.changes = pages(w, (page) => ({
			...page,
			records: [...old, ...now.filter((r) => r.id === head)],
		}));
		await b.sync();
		expect(await title(b, w.id.lunch)).toBe("Cake");
		expect((await b.issues()).filter((i) => i.id === lunch)).toEqual([
			{ id: lunch, kind: "older", table: "Expense", rowId: w.id.lunch },
		]);
		// The mark is kept through a restart.
		await b.restart();
		await b.sync();
		expect(await title(b, w.id.lunch)).toBe("Cake");
	});

	it("a phone whose cache was cleared still knows the newest head it saw", async () => {
		const w = await newWorld();
		// One that wrote it, and one that only pulled it.
		const [a, b] = await w.phones(2);
		const old = await all(w);
		const cake = ok<{ expense: { id: string } }>(
			await a.do("expenses.create", { ...rename("", "Cake"), id: undefined }),
		).expense.id;
		await a.sync();
		await b.sync();
		for (const phone of [a, b]) {
			ok(await phone.do("expenses.update", rename(cake, "Pie")));
			phone.faults.changes = pages(w, (page) => ({ ...page, records: old }));
			await phone.wipeCache();
			// The old rows are not shown, and nothing is decided over them.
			expect(await phone.sync()).toMatchObject({ status: "syncing", sent: 0 });
			expect(await kinds(phone)).toEqual(["older"]);
			await expect(title(phone, w.id.lunch)).rejects.toThrow("not_ready");
			// It has no copy to send, so only taking the server's helps.
			const [issue] = await phone.issues();
			ok(await phone.store.retry(issue?.id as string));
			expect(await phone.sync()).toMatchObject({ status: "syncing" });
			await phone.store.discard(issue?.id as string);
			await phone.sync();
			expect(await title(phone, w.id.lunch)).toBe("Lunch");
		}
	});

	it("P13: one unreadable record never blocks the others", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const { lunch, rent } = places(w);
		const newer = { ...w.rows.find((r) => r.table === "Expense")?.row };
		const strange = sealWrite(
			p,
			{
				...w.keys,
				sealWith: { keyId: w.keys.sealWith.keyId, key: new Uint8Array(32) },
			},
			rent,
			1,
			{},
		);
		await w.put({
			// A row this app's database cannot hold.
			[lunch]: { table: "Expense", row: { ...newer, date: "someday" } },
			[rent]: strange,
			[recordId(p, w.keys, "Tomorrow", "x")]: {
				table: "Tomorrow",
				row: { id: "x" },
			},
		});
		const cake = ok<{ expense: { id: string } }>(
			await a.do("expenses.create", { ...rename("", "Cake"), id: undefined }),
		);
		expect(await a.sync()).toMatchObject({ status: "ok", sent: 1, issues: 3 });
		expect(await kinds(a)).toEqual(["altered", "unreadable", "unreadable"]);
		const fresh = await w.fresh();
		expect(await title(fresh, cake.expense.id)).toBe("Cake");
		expect(await fresh.read("accounts.balance", { id: w.id.cash })).toBe(
			"1000",
		);
	});

	it("an action never writes over a record this phone could not read", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const { lunch } = places(w);
		const sealed = sealWrite(p, w.keys, lunch, 1, {
			table: "Tomorrow",
			row: {},
		});
		await w.put({ [lunch]: sealed });
		ok(await a.do("expenses.update", rename(w.id.lunch, "Cake")));
		await a.sync();
		expect(await a.issues()).toMatchObject([
			{ kind: "unreadable", id: lunch },
			{ kind: "refused", error: { code: "record_unreadable" } },
		]);
		expect((await all(w)).find((r) => r.id === lunch)?.ciphertext).toBe(
			sealed.ciphertext,
		);
		// Set aside by the person, it can be written over.
		await a.store.discard(lunch);
		const [kept] = await a.issues();
		ok(await a.store.retry(kept?.id as string));
		expect(await a.sync()).toMatchObject({ sent: 1, issues: 0 });
		expect(await title(await w.fresh(), w.id.lunch)).toBe("Cake");
	});

	it("P19: after a server restore every record the phone holds is present or listed, and can be sent again", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const { lunch, head } = places(w);
		const backup = await all(w);
		const cake = ok<{ expense: { id: string } }>(
			await a.do("expenses.create", { ...rename("", "Cake"), id: undefined }),
		).expense.id;
		await a.sync();
		ok(await a.do("expenses.update", rename(w.id.lunch, "Dinner")));
		await a.sync();
		const before = await a.rows();

		await w.restore(backup);
		await a.sync();
		expect(await a.rows()).toEqual(before);
		const made = recordId(p, w.keys, "Expense", cake);
		const listed = Object.fromEntries(
			(await a.issues()).map((i) => [i.id, i.kind]),
		);
		expect(listed).toEqual({
			[lunch]: "older",
			[made]: "missing",
			[head]: "older",
		});

		for (const id of Object.keys(listed)) ok(await a.store.retry(id));
		expect(await a.sync()).toMatchObject({ status: "ok", issues: 0 });
		const fresh = await w.fresh();
		expect(await fresh.rows()).toEqual(before);
		await b.sync();
		expect(await b.rows()).toEqual(before);
		// The mark came down with the head, so a cleared cache finds nothing wrong.
		await a.wipeCache();
		expect(await a.sync()).toMatchObject({ status: "ok", issues: 0 });
	});

	it("taking the server's copy after a restore drops this phone's", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const { lunch } = places(w);
		const old = await all(w);
		ok(await a.do("expenses.update", rename(w.id.lunch, "Dinner")));
		await a.sync();
		a.faults.changes = pages(w, (page) => ({ ...page, records: old }));
		await a.sync();
		for (const { id } of await a.issues()) await a.store.discard(id);
		expect(await a.sync()).toMatchObject({ issues: 0 });
		expect(await title(a, w.id.lunch)).toBe("Lunch");
		expect((await a.rows())[lunch]).toBeDefined();
	});

	it("a record a newer app sealed in a later form is unreadable, not misread", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const { lunch } = places(w);
		const row = w.rows.find((r) => r.table === "Expense")?.row as never;
		const place = {
			userId: w.userId,
			recordId: lunch,
			version: 2,
			...VAULT_ENTITIES.row,
		};
		const sealed = sealRecord(p, w.keys.sealWith, place, 2, {
			table: "Expense",
			row,
		});
		await w.put({
			[lunch]: {
				id: lunch,
				...VAULT_ENTITIES.row,
				baseVersion: 1,
				ciphertext: encodeSealed(sealed),
			},
		});
		await a.sync();
		expect(await kinds(a)).toEqual(["unreadable"]);
		expect(await title(a, w.id.lunch)).toBe("Lunch");
	});

	it("P52: a fork (same version, different content) is refused and listed", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const { lunch, head } = places(w);
		const now = await all(w);
		const row = w.rows.find((r) => r.table === "Expense")?.row;
		const forged = sealWrite(p, w.keys, lunch, 0, {
			table: "Expense",
			row: { ...row, title: "Fork" },
		});
		a.faults.changes = pages(w, (page) => ({
			...page,
			records: [
				...now.filter((r) => r.id === head),
				{
					id: lunch,
					...VAULT_ENTITIES.row,
					version: 1,
					ciphertext: forged.ciphertext,
					deletedAt: null,
				},
			],
		}));
		await a.sync();
		expect(await kinds(a)).toEqual(["forked"]);
		expect(await title(a, w.id.lunch)).toBe("Lunch");
		// The same content again is no fork.
		a.faults.changes = undefined;
		await a.store.discard(lunch);
		await a.sync();
		await a.sync();
		expect(await a.issues()).toEqual([]);
		expect(await title(a, w.id.lunch)).toBe("Lunch");
	});

	it("a vault that shows no head yet is not shown as an empty account", async () => {
		const w = await newWorld();
		await w.upload();
		const phone = w.phone();
		phone.faults.changes = pages(w, (page) => ({
			...page,
			records: [],
			hasMore: false,
		}));
		await phone.restart();
		await phone.sync();
		expect(await phone.do("expenses.create", {})).toMatchObject({
			error: { code: "not_ready" },
		});
		phone.faults.changes = undefined;
		await phone.wipeCache();
		await phone.sync();
		expect(await title(phone, w.id.lunch)).toBe("Lunch");
	});

	it("a first pull that was cut off goes on where it stopped", async () => {
		const w = await newWorld();
		await w.upload();
		const head = (await all(w)).find(
			(r) => r.id === headId(p, w.keys),
		) as VaultChangesDto["records"][number];
		const phone = w.phone();
		const asked: (string | undefined)[] = [];
		phone.faults.changes = async (q) => {
			asked.push(q.cursor);
			if (asked.length === 2) throw new Error("offline");
			// The head comes with the first page here: still not all of it.
			const page = await w.vault.changes(q);
			const rest = page.records.filter((r) => r.id !== head.id);
			return { ...page, records: asked.length === 1 ? [head, ...rest] : rest };
		};
		await phone.restart();
		expect(await phone.sync()).toMatchObject({ status: "offline" });
		// Half the rows are not shown as if they were all.
		expect(await phone.do("accounts.balance", {})).toMatchObject({
			error: { code: "not_ready" },
		});
		await phone.restart();
		expect(await phone.sync()).toMatchObject({ status: "ok", issues: 0 });
		expect(asked[2]).toBe(asked[1]);
		expect(asked[2]).toBeDefined();
		expect(await phone.rows()).toEqual(await (await w.fresh()).rows());
	});

	it("an unreadable version set aside stays quiet when the whole vault is pulled again", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const { lunch } = places(w);
		let version = 2;
		a.faults.changes = pages(w, (page) => ({
			...page,
			records: [
				...page.records.filter((r) => r.id !== lunch),
				{
					id: lunch,
					...VAULT_ENTITIES.row,
					version,
					ciphertext: "AAAA",
					deletedAt: null,
				},
			],
		}));
		await a.sync();
		expect(await kinds(a)).toContain("altered");
		await a.store.discard(lunch);
		await a.sync();
		expect(await kinds(a)).not.toContain("altered");
		// Another version is another question.
		version = 3;
		await a.sync();
		expect(await kinds(a)).toContain("altered");
		expect(await title(a, w.id.lunch)).toBe("Lunch");
	});

	it("a locked phone calls nobody and keeps what it has", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		ok(await a.do("expenses.update", rename(w.id.lunch, "Cake")));
		a.lock();
		a.faults.changes = async () => expect.unreachable();
		expect(await a.sync()).toMatchObject({ status: "locked", sent: 0 });
		expect(
			await a.do("expenses.update", rename(w.id.lunch, "Pie")),
		).toMatchObject({ ok: false, error: { code: "locked" } });
		a.unlock();
		expect(await title(a, w.id.lunch)).toBe("Cake");
	});
}
