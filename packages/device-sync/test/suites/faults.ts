/**
 * What a restored server, a damaged record or an app that died at one step once
 * took from a person without a word, or told them wrongly: each as they see it,
 * by rows, balances, the list and the receipt.
 */
import { expect, it } from "vitest";
import { type Batch, KEEP_SENT_MS } from "../../src/action-log";
import { headId, recordId } from "../../src/records";
import type { Issue, SetAsideRow } from "../../src/types";
import { balanceOf, books, spend, titles } from "../ledger";
import { type NewWorld, ok, type Phone, p, type World } from "../world";
import { sharedCost } from "./restore";

const kinds = async (phone: Phone) =>
	(await phone.issues()).map((i) => i.kind).sort();
type Choice = Extract<Issue, { kind: "set_aside" }>;
const choices = async (phone: Phone) =>
	(await phone.issues()).filter((i): i is Choice => i.kind === "set_aside");
const lostRows = async (phone: Phone) =>
	(await choices(phone)).flatMap(({ rows }) => rows);
const receipt = (phone: Phone) => phone.store.period.receiptFor();
const row = async (phone: Phone, id: string) =>
	Object.values(await phone.rows()).find((r) => r.row.id === id)?.row;
const lunch = (w: World, title: string, amount = "12.5") => ({
	id: w.id.lunch,
	title,
	amount,
	currency: "ARS",
	date: "2026-12-23",
});
interface Made {
	id: string;
	expense: { id: string };
	undo: string;
}
const make = async (phone: Phone, route: string, input: object) =>
	ok<Made & Record<string, unknown>>(await phone.do(route, input));
/** Gives a record up at the person's word, on a phone that never had it. */
async function giveUp(w: World, record: string) {
	const guest = await w.fresh();
	expect(await guest.discard(record)).toBe("done");
	await guest.sync();
	return guest;
}
const move = (w: World, id: string, amount: string) => ({
	id,
	fromEnvelopeId: w.id.food,
	toEnvelopeId: w.id.fun,
	amount,
});

/** B's upload is stored and its answer lost; `then` follows, and what B tries next goes in the journal and never gets there. */
async function twoInDoubt(w: World, b: Phone, then: () => Promise<unknown>) {
	const { changes } = w.vault;
	const before = await w.pulled();
	b.faults.writes = async (batch) => {
		await w.vault.writes(batch);
		throw new Error("the connection dropped");
	};
	await b.sync();
	await then();
	b.faults.changes = async () => ({
		records: before,
		cursor: "",
		hasMore: false,
	});
	b.faults.writes = async () => {
		throw new Error("offline");
	};
	await b.sync();
	b.faults.changes = changes;
	b.faults.writes = undefined;
	expect(await b.actions.keys("batch:")).toHaveLength(2);
}
/** The phone starts with the later upload first in its journal, which is in the order of their random names. */
async function startsWithTheLater(b: Phone) {
	const all = (await b.actions.entries("batch:")).map(
		([key, text]): [string, Batch] => [key, JSON.parse(text)],
	);
	const sorted = all.sort(
		([, x], [, y]) => y.settles.length - x.settles.length,
	);
	for (const [key] of sorted) await b.actions.delete(key);
	for (const [n, [, batch]] of sorted.entries())
		await b.actions.set(`batch:${n}`, JSON.stringify({ ...batch, id: `${n}` }));
	await b.restart();
}
/** The head is damaged, and phone `a` writes it again from its own copy. */
async function headPutBack(w: World, a: Phone) {
	const head = headId(p, w.keys);
	await w.backend.damage(head);
	for (let n = 0; n < 2; n++) await a.sync();
	expect(await a.discard(head)).toBe("done");
	await a.sync();
}

export function faultsSuite(newWorld: NewWorld) {
	// ── A row given up after a restore ──────────────────────────────────────

	it("a row nobody edited since protection came on, given up by one phone after a restore, is listed by the one that had it", async () => {
		const seeds = {
			Category: ["red", "name"],
			AssetAccount: ["cash", "name"],
			RecurringTemplate: ["rent", "name"],
			Envelope: ["fun", "name"],
			Expense: ["lunch", "title"],
		} as const;
		for (const [table, [name, column]] of Object.entries(seeds)) {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			const id = recordId(p, w.keys, table, w.id[name]);
			const had = (await a.rows())[id]?.row;
			await w.restore(await w.pulled());
			await w.backend.damage(id);
			await giveUp(w, id);
			for (const phone of [a, b]) {
				await phone.sync();
				expect((await phone.rows())[id], table).toBeUndefined();
				expect(await lostRows(phone), table).toMatchObject([
					{ record: id, change: "added", mine: had },
				]);
				expect(await receipt(phone), table).toBeNull();
			}
			const [choice] = await choices(a);
			ok(await a.retry(choice?.id as string));
			for (const phone of [a, b, a]) await phone.sync();
			for (const phone of [a, b, await w.fresh()]) {
				expect((await phone.rows())[id]?.row[column], table).toBe(
					had?.[column],
				);
				expect(await choices(phone), table).toEqual([]);
			}
		}
	}, 240_000);

	it("the category of a shared cost from before protection came on is listed too when it is given up after a restore", async () => {
		const w = await newWorld();
		w.shared.push(...sharedCost(w));
		await w.upload();
		const id = "my-share";
		const link = recordId(p, w.keys, "SplitParticipant", id);
		await w.put({
			[link]: {
				table: "SplitParticipant",
				row: { id, categoryId: w.id.red, categorySource: "USER" },
			},
		});
		const a = await w.fresh();
		expect(await a.read("test.linked", { id })).toBe(w.id.red);
		await w.restore(await w.pulled());
		await w.backend.damage(link);
		await giveUp(w, link);
		await a.sync();
		expect(await a.read("test.linked", { id })).toBe(null);
		const [choice] = await choices(a);
		expect(choice?.rows).toMatchObject([{ record: link, change: "edited" }]);
		ok(await a.retry(choice?.id as string));
		await a.sync();
		expect(await a.issues()).toEqual([]);
		expect(await (await w.fresh()).read("test.linked", { id })).toBe(w.id.red);
	});

	it("a row given up after a restore is listed too by a phone that could not read the head when it was told of the restore", async () => {
		for (const [table, name, withheld] of [
			["Envelope", "fun"],
			["Expense", "lunch"],
			// And the vault does not add up to its head for this phone.
			["Envelope", "fun", "withheld"],
		] as const) {
			const w = await newWorld();
			const [a] = await w.phones(1);
			ok(await a.do("expenses.update", lunch(w, "Dinner")));
			await a.sync();
			const backup = await w.pulled();
			ok(await a.do("categories.update", { id: w.id.red, name: "Rojo" }));
			await a.sync();
			await w.restore(backup);
			const [head, id] = [
				headId(p, w.keys),
				recordId(p, w.keys, table, w.id[name]),
			];
			for (const one of [head, id]) await w.backend.damage(one);
			for (let n = 0; n < 2; n++) await a.sync();
			// The same byte turned again: the head can be read once more.
			await w.backend.damage(head);
			const guest = await giveUp(w, id);
			if (withheld) {
				const { expense } = await make(
					guest,
					"expenses.create",
					spend(w, "Tea", "5"),
				);
				await guest.sync();
				const hidden = recordId(p, w.keys, "Expense", expense.id);
				a.faults.changes = async (q) => {
					const page = await w.vault.changes(q);
					const records = page.records.filter((r) => r.id !== hidden);
					return { ...page, records };
				};
			}
			for (let n = 0; n < 2; n++) await a.sync();
			expect(await lostRows(a), table).toMatchObject(
				expect.arrayContaining([
					expect.objectContaining({ record: id, change: "added" }),
				]),
			);
			if (withheld) {
				expect(await kinds(a)).toContain("withheld");
				continue;
			}
			for (const { id: choice } of await choices(a)) ok(await a.retry(choice));
			await a.sync();
			expect(await row(await w.fresh(), w.id[name]), table).toBeDefined();
		}
	});

	it("a deletion under a record that was given up after a restore needs no entry", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		ok(await a.do("expenses.delete", { params: { id: w.id.lunch } }));
		await a.sync();
		const id = recordId(p, w.keys, "Expense", w.id.lunch);
		await w.restore(await w.pulled());
		await w.backend.damage(id);
		await giveUp(w, id);
		await a.sync();
		expect(await a.issues()).toEqual([]);
		expect(await titles(await w.fresh())).toEqual([]);
	});

	// ── Two uploads in doubt ────────────────────────────────────────────────

	type Later = (w: World, taxi: Made) => readonly [string, object];
	const LATER: Record<"undo" | "edit" | "delete", Later> = {
		undo: (_w, taxi) => ["expenses.undo", { token: taxi.undo }],
		edit: (w, taxi) => [
			"expenses.update",
			{ ...spend(w, "Taxi", "50"), id: taxi.expense.id },
		],
		delete: (_w, taxi) => [
			"expenses.delete",
			{ params: { id: taxi.expense.id } },
		],
	};

	it.each(Object.keys(LATER) as (keyof typeof LATER)[])(
		"the %s made after an upload whose answer was lost still goes when the head was damaged and put back, wherever the app dies",
		async (what) => {
			for (const isNamed of [true, false])
				for (let crashIn = 0; ; crashIn++) {
					const w = await newWorld();
					const [a, b] = await w.phones(2);
					const taxi = await make(b, "expenses.create", spend(w, "Taxi", "27"));
					await make(b, "transfers.create", {
						from: w.id.cash,
						to: w.id.bank,
						amount: "18",
					});
					await twoInDoubt(w, b, async () =>
						ok(await b.do(...LATER[what](w, taxi))),
					);
					// Whose copy the head is written again from: one that names the first
					// upload, or one from before it.
					if (isNamed) await a.sync();
					await headPutBack(w, a);
					if (!isNamed) await startsWithTheLater(b);
					const at = `named ${isNamed}, step ${crashIn}`;
					b.faults.crashIn = crashIn;
					await b.sync().catch(() => undefined);
					const unused = b.faults.crashIn !== undefined;
					b.faults.crashIn = undefined;
					await b.restart();
					for (let n = 0; n < 2; n++) await b.sync();
					expect(await b.issues(), at).toEqual([]);
					const fresh = await w.fresh();
					const there = await row(fresh, taxi.expense.id);
					expect(there?.amount, at).toBe(what === "edit" ? "50" : undefined);
					expect(await balanceOf(fresh, w.id.cash), at).toBe(
						what === "edit" ? "955" : "982",
					);
					expect(await balanceOf(fresh, w.id.bank), at).toBe("1018");
					if (unused) break;
				}
		},
		120_000,
	);

	it("a delete that never got there is not taken for stored because somebody changed the row since", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		await make(b, "expenses.create", spend(w, "Taxi", "27"));
		await twoInDoubt(w, b, async () =>
			ok(await b.do("expenses.delete", { params: { id: w.id.lunch } })),
		);
		await headPutBack(w, a);
		// Newer than the delete, so the delete must not destroy it, and must say so.
		ok(await a.do("expenses.update", lunch(w, "Dinner")));
		await a.sync();
		for (let n = 0; n < 2; n++) await b.sync();
		expect(await b.issues()).toMatchObject([
			{ kind: "refused", action: { route: ["expenses", "delete"] } },
		]);
		expect(await titles(await w.fresh())).toEqual(["Dinner", "Taxi"]);
	});

	it("of two uploads nothing tells apart any more the one the head names, or else the one that did less, counts as stored, so nothing is dropped", async () => {
		for (const isNamed of [true, false])
			for (let crashIn = 0; ; crashIn++) {
				const w = await newWorld();
				const [a, b] = await w.phones(2);
				const taxi = await make(b, "expenses.create", spend(w, "Taxi", "27"));
				const { id } = taxi.expense;
				await twoInDoubt(w, b, async () =>
					ok(await b.do(...LATER.edit(w, taxi))),
				);
				if (isNamed) await a.sync();
				await headPutBack(w, a);
				// The one row they differ in has another version by now.
				ok(await a.do("expenses.update", { ...spend(w, "Cab", "27"), id }));
				await a.sync();
				if (!isNamed) await startsWithTheLater(b);
				const at = `named ${isNamed}, step ${crashIn}`;
				b.faults.crashIn = crashIn;
				await b.sync().catch(() => undefined);
				const unused = b.faults.crashIn !== undefined;
				b.faults.crashIn = undefined;
				await b.restart();
				for (let n = 0; n < 2; n++) await b.sync();
				expect(await b.issues(), at).toEqual([]);
				expect(await row(await w.fresh(), id), at).toMatchObject({
					title: "Cab",
					amount: "50",
				});
				if (unused) break;
			}
	}, 240_000);

	it("when the later of two uploads is the stored one, nothing it did is run again and refused", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		await make(b, "expenses.create", spend(w, "Taxi", "27"));
		b.faults.writes = async () => {
			throw new Error("offline");
		};
		await b.sync();
		ok(await b.do("expenses.delete", { params: { id: w.id.lunch } }));
		b.faults.writes = async (batch) => {
			b.faults.writes = undefined;
			await w.vault.writes(batch);
			throw new Error("the connection dropped");
		};
		await b.sync();
		expect(await b.actions.keys("batch:")).toHaveLength(2);
		await headPutBack(w, a);
		expect(await b.sync()).toMatchObject({ sent: 2, issues: 0 });
		expect(await titles(await w.fresh())).toEqual(["Taxi"]);
	});

	it("an upload that never got there is not taken for stored because another phone posted the same due item and changed it since", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const rent = { templateId: w.id.rent, due: "2026-12-24" };
		for (const phone of [a, b])
			ok(await phone.do("recurring.post", rent, { job: "post" }));
		ok(await b.do("expenses.update", lunch(w, "Dinner")));
		b.faults.writes = async () => {
			b.faults.writes = undefined;
			throw new Error("offline");
		};
		await b.sync();
		ok(await a.do("expenses.update", lunch(w, "Lunch", "99")));
		await a.sync();
		const posted = Object.values(await a.rows()).find(
			(r) => r.row.title === "Rent",
		)?.row;
		ok(
			await a.do("expenses.update", {
				...lunch(w, "Rent and heating", "250000"),
				id: posted?.id,
			}),
		);
		await headPutBack(w, a);
		for (let n = 0; n < 2; n++) await b.sync();
		expect(await b.issues()).toEqual([]);
		expect(await row(await w.fresh(), w.id.lunch)).toMatchObject({
			title: "Dinner",
			amount: "99",
		});
	});

	// ── A write that is stored, or listed as refused ────────────────────────

	it("a refused write that is stored after a restore is not listed any more, wherever the app died before", async () => {
		let stored = 0;
		for (let crashIn = 0; ; crashIn++) {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			const backup = await w.pulled();
			ok(await b.do("budget.move", move(w, "theirs", "80")));
			ok(await a.do("budget.move", move(w, "mine", "80")));
			await make(a, "expenses.create", spend(w, "Taxi", "27"));
			await b.sync();
			// The upload is stored; the app dies while it settles it.
			a.faults.writes = async (batch) => {
				a.faults.writes = undefined;
				await w.vault.writes(batch);
				a.faults.crashIn = crashIn;
			};
			await a.sync().catch(() => undefined);
			const unused = a.faults.crashIn !== undefined;
			a.faults.crashIn = undefined;
			await w.restore(backup);
			await a.restart();
			for (let n = 0; n < 2; n++) await a.sync();
			const isStored = !!(await row(await w.fresh(), "mine"));
			const refusals = (await a.issues()).filter((i) => i.kind === "refused");
			expect(refusals, `step ${crashIn}`).toHaveLength(isStored ? 0 : 1);
			if (isStored) stored++;
			if (unused) break;
		}
		expect(stored).toBeGreaterThan(0);
	}, 240_000);

	it("a write this phone was honestly refused leaves the list once another phone has put it back", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		const { id } = await make(a, "transfers.create", {
			from: w.id.cash,
			to: w.id.bank,
			amount: "100",
		});
		a.faults.writes = async (batch) => {
			a.faults.writes = undefined;
			await w.vault.writes(batch);
			throw new Error("the connection dropped");
		};
		await a.sync();
		await b.sync();
		await w.restore(backup);
		const cash = recordId(p, w.keys, "AssetAccount", w.id.cash);
		await w.backend.damage(cash, { key: true });
		for (let n = 0; n < 2; n++) await a.sync();
		const refused = (await a.issues()).filter((i) => i.kind === "refused");
		expect(refused).toMatchObject([{ error: { code: "record_unreadable" } }]);
		await b.sync();
		expect(await b.discard(cash)).toBe("done");
		await b.sync();
		const [choice] = await choices(b);
		ok(await b.retry(choice?.id as string));
		for (const phone of [b, a, a]) await phone.sync();
		expect(await row(await w.fresh(), id)).toBeDefined();
		expect((await kinds(a)).filter((kind) => kind === "refused")).toEqual([]);
	});

	it("a refused write that is tried again is sent or listed, wherever the app dies, so what is let go of is never sent", async () => {
		let sent = 0;
		for (let crashIn = 0; ; crashIn++) {
			const w = await newWorld();
			const [a] = await w.phones(1);
			const { expense } = await make(
				a,
				"expenses.create",
				spend(w, "Taxi", "27"),
			);
			a.faults.refuse = true;
			await a.sync();
			a.faults.refuse = false;
			const [issue] = await a.issues();
			a.faults.crashIn = crashIn;
			await a.retry(issue?.id as string).catch(() => undefined);
			const unused = a.faults.crashIn !== undefined;
			a.faults.crashIn = undefined;
			await a.restart();
			const listed = (await a.issues()).filter((i) => i.kind === "refused");
			// The outbox, which never heard, gets the answer that holds now.
			if (listed.length === 0 && issue?.kind === "refused")
				expect((await a.store.write(issue.action)).ok).toBe(true);
			for (const { id } of listed) expect(await a.discard(id)).toBe("done");
			for (let n = 0; n < 2; n++) await a.sync();
			const isStored = !!(await row(await w.fresh(), expense.id));
			expect(isStored, `step ${crashIn}`).toBe(listed.length === 0);
			expect(await a.issues(), `step ${crashIn}`).toEqual([]);
			if (isStored) sent++;
			if (unused) break;
		}
		expect(sent).toBeGreaterThan(1);
	});

	it("a write tried again and undone before it was sent is not listed as refused after all, wherever the app died", async () => {
		for (let crashIn = 0; ; crashIn++) {
			const w = await newWorld();
			const [a] = await w.phones(1);
			const { undo } = await make(a, "expenses.create", spend(w, "Taxi", "27"));
			a.faults.refuse = true;
			await a.sync();
			a.faults.refuse = false;
			const [issue] = await a.issues();
			a.faults.crashIn = crashIn;
			await a.retry(issue?.id as string).catch(() => undefined);
			const unused = a.faults.crashIn !== undefined;
			a.faults.crashIn = undefined;
			await a.restart();
			const isListed = (await a.issues()).length > 0;
			if (!isListed) ok(await a.do("expenses.undo", { token: undo }));
			await a.sync();
			expect(await a.issues(), `step ${crashIn}`).toHaveLength(
				isListed ? 1 : 0,
			);
			await a.restart();
			expect(await a.issues(), `step ${crashIn}`).toHaveLength(
				isListed ? 1 : 0,
			);
			expect(await titles(await w.fresh())).toEqual(["Lunch"]);
			if (unused) break;
		}
	});

	it("the refusal of a write that was tried again stays gone, a month after it was sent and when the person lets go of the write", async () => {
		for (const isSent of [true, false]) {
			const w = await newWorld();
			const [a] = await w.phones(1);
			await make(a, "expenses.create", spend(w, "Taxi", "27"));
			a.faults.refuse = true;
			await a.sync();
			a.faults.refuse = false;
			const [issue] = await a.issues();
			// The app dies between keeping the action and dropping its refusal.
			a.faults.crashIn = 1;
			await a.retry(issue?.id as string).catch(() => undefined);
			await a.restart();
			if (isSent) {
				expect(await a.sync()).toMatchObject({ sent: 1, issues: 0 });
				w.wait(KEEP_SENT_MS + 1);
				// The newest one is always kept, so this one no longer is.
				await make(a, "expenses.create", spend(w, "Tea", "5"));
			} else {
				await w.restore([]);
				await w.upload();
				expect(await a.sync()).toMatchObject({ otherPeriod: true });
				expect(await kinds(a)).toEqual(["held"]);
				expect(await a.discard(issue?.id as string)).toBe("done");
			}
			expect(await a.issues()).toEqual([]);
			await a.restart();
			expect(await a.issues()).toEqual([]);
		}
	});

	// ── An account that comes back ──────────────────────────────────────────

	it("an account given up and written again by a Keep asks for its balance, and no receipt is given until the person answers", async () => {
		for (const isLeg of [true, false]) {
			const w = await newWorld();
			const [a] = await w.phones(1);
			const backup = await w.pulled();
			await make(a, "expenses.create", spend(w, "Taxi", "100"));
			await a.sync();
			await w.restore(backup);
			const c = await w.fresh();
			await make(c, "expenses.create", spend(w, "Tea", "5"));
			await c.sync();
			const cash = recordId(p, w.keys, "AssetAccount", w.id.cash);
			await w.backend.damage(cash);
			await giveUp(w, cash);
			await a.sync();
			const isTaxi = (r: SetAsideRow) => r.table === "Expense";
			// The account goes in as what the kept leg names, or as a row of its own choice.
			const kept = (await choices(a)).find(
				({ rows }) => rows.some(isTaxi) === isLeg,
			);
			ok(await a.retry(kept?.id as string));
			// More on the account before the Keep is sent says nothing of its balance.
			await make(a, "expenses.create", spend(w, "Bus", "2"));
			for (let n = 0; n < 2; n++) await a.sync();
			const fresh = await w.fresh();
			for (const phone of [a, fresh]) {
				expect(await kinds(phone), `leg ${isLeg}`).toContain("check_balance");
				expect(await receipt(phone)).toBeNull();
			}
			// What it asks for is needed: the vault has the tea, and the balance not.
			const [stored, byLegs] = (await books(fresh))[w.id.cash] ?? [];
			expect(stored).not.toBe(byLegs);
			ok(
				await a.do("accounts.updateBalance", {
					id: w.id.cash,
					balance: String(byLegs),
				}),
			);
			for (const phone of [a, a, fresh]) await phone.sync();
			for (const phone of [a, fresh])
				expect(await kinds(phone)).not.toContain("check_balance");
		}
	});

	it("a balance typed before the account's Keep is sent settles the question", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		await w.restore(await w.pulled());
		const cash = recordId(p, w.keys, "AssetAccount", w.id.cash);
		await w.backend.damage(cash);
		await giveUp(w, cash);
		await a.sync();
		const [choice] = await choices(a);
		ok(await a.retry(choice?.id as string));
		ok(await a.do("accounts.updateBalance", { id: w.id.cash, balance: "870" }));
		for (let n = 0; n < 2; n++) await a.sync();
		for (const phone of [a, await w.fresh()]) {
			expect(await phone.issues()).toEqual([]);
			expect(await balanceOf(phone, w.id.cash)).toBe("870");
		}
	});

	// ── An honest server ────────────────────────────────────────────────────

	it("an upload whose answer was lost is not said to be altered while this phone's question on the account waits, wherever the app dies", async () => {
		for (let crashIn = 0; ; crashIn++) {
			const w = await newWorld();
			const [a] = await w.phones(1);
			ok(
				await a.do("accounts.updateBalance", { id: w.id.cash, balance: "900" }),
			);
			await a.sync();
			const snapshot = Object.entries(await a.rows()).find(
				([, r]) => r.table === "AssetSnapshot",
			)?.[0] as string;
			await make(a, "expenses.create", spend(w, "Taxi", "27"));
			a.faults.writes = async (batch) => {
				a.faults.writes = undefined;
				await w.vault.writes(batch);
				throw new Error("the connection dropped");
			};
			await a.sync();
			// The phone's copy goes back over it, and it asks about the account.
			await w.backend.damage(snapshot);
			await giveUp(w, snapshot);
			a.faults.crashIn = crashIn;
			await a.sync().catch(() => undefined);
			const unused = a.faults.crashIn !== undefined;
			a.faults.crashIn = undefined;
			await a.restart();
			for (let n = 0; n < 3; n++) {
				await a.sync();
				expect(await kinds(a), `step ${crashIn}, sync ${n}`).toEqual([
					"check_balance",
				]);
			}
			// Not blocked: it can still be spent from.
			await make(a, "expenses.create", spend(w, "Tea", "1"));
			expect(await a.sync()).toMatchObject({ status: "ok", sent: 1 });
			const fresh = await w.fresh();
			expect(await titles(fresh)).toEqual(["Lunch", "Taxi", "Tea"]);
			expect(await balanceOf(fresh, w.id.cash)).toBe("872");
			if (unused) break;
		}
	}, 240_000);

	// ── An account this phone cannot read ───────────────────────────────────

	it("a write that moves an account this phone has no copy of is refused, and goes through once the account is back", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const taxi = await make(b, "expenses.create", spend(w, "Taxi", "100"));
		await b.sync();
		await a.sync();
		const cash = recordId(p, w.keys, "AssetAccount", w.id.cash);
		// Under another key, so A's copy waits for the person.
		await w.backend.damage(cash, { key: true });
		// One made before the phone lost its copy waits too: it is run again.
		await make(b, "expenses.create", spend(w, "Tea", "7"));
		await b.wipeCache();
		for (let n = 0; n < 2; n++) await b.sync();
		const gone = { params: { id: taxi.expense.id } };
		expect(await b.do("expenses.delete", gone)).toEqual({
			ok: false,
			error: { code: "record_unreadable", status: 409 },
		});
		expect(await kinds(b)).toEqual(["refused", "unreadable"]);
		// What moves no such account is not held up.
		await make(b, "expenses.create", {
			...spend(w, "Bus", "3"),
			accountId: w.id.bank,
		});
		await b.sync();
		expect(await titles(await w.fresh())).toEqual(["Bus", "Lunch", "Taxi"]);

		for (let n = 0; n < 2; n++) await a.sync();
		await a.discard(cash);
		for (const phone of [a, b, a]) await phone.sync();
		ok(await b.do("expenses.delete", gone));
		const [refused] = (await b.issues()).filter((i) => i.kind === "refused");
		ok(await b.retry(refused?.id as string));
		for (const phone of [b, a]) await phone.sync();
		for (const phone of [a, b, await w.fresh()]) {
			expect(await kinds(phone)).toEqual([]);
			// 1,000 less the tea of 7.
			expect((await books(phone))[w.id.cash]).toEqual([993, 993]);
		}
		expect(await receipt(a)).not.toBeNull();
	});
}
