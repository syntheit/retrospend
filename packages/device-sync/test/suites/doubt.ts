/** What a phone makes of an upload it does not know the outcome of, of a feed that lags, and of an opener that slept. */
import { encodeSealed, sealRecord, VAULT_ENTITIES } from "@retrospend/crypto";
import { expect, it } from "vitest";
import { countUnsent } from "../../src/action-log";
import { LEASE_MS } from "../../src/lease";
import { headId, recordId } from "../../src/records";
import { balanceOf, books, spend, titles } from "../ledger";
import { Crash, type NewWorld, ok, type Phone, p, type World } from "../world";

const kinds = async (phone: Phone) =>
	(await phone.issues()).map((i) => i.kind).sort();
const buy = async (w: World, phone: Phone, title: string, amount = "100") =>
	ok<{ expense: { id: string }; undo: string }>(
		await phone.do("expenses.create", spend(w, title, amount)),
	);
/** The next upload is stored, and its answer lost. */
const losesAnswer = (w: World, phone: Phone) => {
	phone.faults.writes = async (batch) => {
		phone.faults.writes = undefined;
		await w.vault.writes(batch);
		throw new Error("the connection dropped");
	};
};
const cash = (w: World, phone: Phone) => balanceOf(phone, w.id.cash);
const lunch = (w: World, title: string) => ({
	id: w.id.lunch,
	title,
	amount: "12.5",
	currency: "ARS",
	date: "2026-12-23",
});

export function doubtSuite(newWorld: NewWorld) {
	it("P48: an unsent undo, edit, delete or bulk delete of a row that nobody here can read is listed, and never taken for done", async () => {
		for (const what of ["undo", "edit", "delete", "bulk"])
			for (const isGivenUp of [false, true]) {
				const w = await newWorld();
				const [a, b] = await w.phones(2);
				const { expense, undo } = await buy(w, a, "Taxi");
				await a.sync();
				await b.sync();
				const { id } = expense;
				const legs = Object.entries(await a.rows()).flatMap(([record, r]) =>
					r.row.expenseId === id ? [record] : [],
				);
				const hurt = [recordId(p, w.keys, "Expense", id), ...legs];
				expect(hurt).toHaveLength(2);
				const made = {
					undo: ["expenses.undo", { token: undo }],
					edit: ["expenses.update", { ...lunch(w, "Bus"), id }],
					delete: ["expenses.delete", { params: { id } }],
					// The one it can still read does not make it done.
					bulk: ["expenses.bulkDelete", { ids: [id, w.id.lunch] }],
				}[what] as [string, object];
				ok(await a.do(...made));
				for (const record of hurt) await w.backend.damage(record);
				await a.wipeCache();
				if (isGivenUp) {
					const c = await w.fresh();
					for (const record of hurt) await c.discard(record);
					await c.sync();
				}
				for (let n = 0; n < 2; n++) await a.sync();
				const refused = async () =>
					(await a.issues()).flatMap((i) =>
						i.kind === "refused" ? [i.action.route.join(".")] : [],
					);
				expect(await refused(), what).toEqual([made[0]]);
				// The other phone puts the row back, and the person still finds it.
				for (const phone of [b, a, b, a]) await phone.sync();
				expect(await titles(await w.fresh()), what).toEqual(["Lunch", "Taxi"]);
				expect(await refused(), what).toEqual([made[0]]);
				const [issue] = (await a.issues()).filter((i) => i.kind === "refused");
				ok(await a.retry(issue?.id as string));
				await a.sync();
				const left = { edit: ["Bus", "Lunch"], bulk: [] }[what] ?? ["Lunch"];
				expect(await titles(await w.fresh()), what).toEqual(left);
			}
	});

	it("a link to a category or an envelope nobody here can read is refused as that, so it is listed and not dropped", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const links = [
			["Category", { expense: { id: "x", categoryId: w.id.red } }],
			["Envelope", { forgive: { paymentId: "x", envelopeId: w.id.food } }],
		] as const;
		const codes = async () =>
			Promise.all(
				links.map(async ([, link]) => {
					const out = await a.do("phone.setLinks", link);
					return out.ok ? "ok" : out.error.code;
				}),
			);
		expect(await codes()).not.toContain("record_unreadable");
		for (const [table, link] of links) {
			const [{ categoryId = "", envelopeId = "" }] = Object.values(link) as [
				Record<string, string>,
			];
			const id = recordId(p, w.keys, table, categoryId || envelopeId);
			await w.backend.damage(id);
		}
		await a.wipeCache();
		await a.sync();
		expect(await codes()).toEqual(["record_unreadable", "record_unreadable"]);
	});

	it("a bulk delete of a row whose damaged record this phone has a good copy of goes through", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		await w.backend.damage(recordId(p, w.keys, "Expense", w.id.lunch));
		a.faults.writes = async () => {
			throw new Error("offline");
		};
		for (let n = 0; n < 2; n++) await a.sync();
		ok(await a.do("expenses.bulkDelete", { ids: [w.id.lunch] }));
		a.faults.writes = undefined;
		for (let n = 0; n < 2; n++) await a.sync();
		expect(await titles(await w.fresh())).toEqual([]);
		expect(await a.issues()).toEqual([]);
	});

	it("P48: Unsent writes survive session end, a failed disk write and an unreadable row", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		await buy(w, a, "Taxi");
		a.faults.fullDisk = true;
		await expect(buy(w, a, "Never saved")).rejects.toThrow("disk full");
		a.faults.fullDisk = false;
		// Stored, but the answer is lost, and another phone's head speaks of it
		// after a restore took it: the phone still knows it is not there.
		losesAnswer(w, a);
		await a.sync();
		await b.sync();
		await w.restore(backup);
		ok(await b.do("categories.update", { id: w.id.red, name: "Rojo" }));
		await b.sync();
		// The session ends, and the keys and the cache go.
		a.faults.changes = async () => {
			throw Object.assign(new Error(), {
				status: 401,
				code: "unauthenticated",
			});
		};
		expect(await a.sync()).toMatchObject({ status: "offline", sent: 0 });
		a.lock();
		await a.wipeCache();
		expect(await a.sync()).toMatchObject({ status: "locked", sent: 0 });
		a.unlock();
		// One record no longer opens, and the write goes all the same.
		const id = recordId(p, w.keys, "Expense", w.id.lunch);
		a.faults.changes = async (q) => {
			const page = await w.vault.changes(q);
			const records = page.records.map((r) =>
				r.id === id ? { ...r, ciphertext: null } : r,
			);
			return { ...page, records };
		};
		expect(await a.sync()).toMatchObject({ status: "ok", sent: 1, issues: 2 });
		// Nothing is left of its sealing, so it may as well be held back.
		expect(await kinds(a)).toEqual(["altered", "withheld"]);
		const fresh = await w.fresh();
		expect(await titles(fresh)).toEqual(["Lunch", "Taxi"]);
		expect(await cash(w, fresh)).toBe("900");
	});

	it("an undo made while its upload is in doubt is never lost: the expense does not come back", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const taxi = await buy(w, a, "Taxi");
		const release = await w.backend.hold();
		losesAnswer(w, a);
		await a.sync();
		ok(await a.do("expenses.undo", { token: taxi.undo }));
		expect(await cash(w, a)).toBe("1000");
		// Nothing left to send, as far as the lagging feed shows.
		expect(await a.sync()).toMatchObject({ status: "syncing", sent: 0 });
		await release();
		expect(await a.sync()).toMatchObject({ status: "ok", issues: 0 });
		await b.sync();
		for (const phone of [a, b]) {
			expect(await titles(phone)).toEqual(["Lunch"]);
			expect(await cash(w, phone)).toBe("1000");
		}
	});

	it("an edit put back while its upload is in doubt is put back in the vault too", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		ok(await a.do("expenses.update", lunch(w, "Dinner")));
		const release = await w.backend.hold();
		losesAnswer(w, a);
		await a.sync();
		ok(await a.do("expenses.update", lunch(w, "Lunch")));
		await a.sync();
		await release();
		await a.sync();
		expect(await titles(await w.fresh())).toEqual(["Lunch"]);
		expect(await a.issues()).toEqual([]);
	});

	it("an upload that never arrived is out of doubt once a head went past it, also when all it carried is refused by now", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		await buy(w, a, "Taxi");
		a.faults.writes = async () => {
			a.faults.writes = undefined;
			throw new Error("offline");
		};
		await a.sync();
		expect(await a.actions.keys("batch:")).toHaveLength(1);
		a.faults.refuse = true;
		expect(await a.sync()).toMatchObject({ status: "ok", sent: 0, issues: 1 });
		expect(await kinds(a)).toEqual(["refused"]);
		expect(await a.actions.keys("batch:")).toEqual([]);
	});

	it("an opener that sleeps past its lease at any write to the stores sends nothing twice and refuses nothing", async () => {
		for (let at = 0; ; at++) {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			ok(
				await a.do("transfers.create", {
					from: w.id.cash,
					to: w.id.bank,
					amount: "100",
				}),
			);
			const taxi = await buy(w, a, "Taxi", "7");
			ok(await a.do("expenses.undo", { token: taxi.undo }));
			// Run a second time, a delete finds nothing to delete.
			ok(await a.do("expenses.delete", { params: { id: w.id.lunch } }));
			const task = await a.second();
			let step = 0;
			let slept: Promise<unknown> | undefined;
			a.faults.nap = async () => {
				if (step++ !== at) return;
				w.wait(LEASE_MS * 2);
				slept = task.sync();
				// The task gets as far as it can before the app wakes up.
				if (at % 2) await slept;
				else await w.backend.settle();
			};
			await a.sync();
			a.faults.nap = undefined;
			await slept;
			for (const phone of [a, b, a]) await phone.sync();
			expect(await a.issues(), `step ${at}`).toEqual([]);
			const fresh = await w.fresh();
			expect(await fresh.rows(), `step ${at}`).toEqual(await a.rows());
			expect(await b.rows(), `step ${at}`).toEqual(await a.rows());
			expect(await books(fresh), `step ${at}`).toEqual({
				[w.id.cash]: [900, 900],
				[w.id.bank]: [1100, 1100],
			});
			if (!slept) break;
		}
	}, 120_000);

	it("an opener that slept before its upload was in the journal does not send it once another one is about to", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		ok(await a.do("expenses.delete", { params: { id: w.id.lunch } }));
		const task = await a.second();
		const later = () => {
			let open: () => void = () => {};
			const gate = new Promise<void>((resolve) => {
				open = resolve;
			});
			return { gate, open };
		};
		const [reached, woken] = [later(), later()];
		let uploads = 0;
		a.faults.writes = async (batch) => {
			if (++uploads === 1) {
				reached.open();
				await woken.gate;
			}
			return w.vault.writes(batch);
		};
		const { swap } = a.actions;
		let slept: Promise<unknown> | undefined;
		a.actions.swap = async (key, from, to) => {
			if (key.startsWith("batch:") && !slept) {
				w.wait(LEASE_MS * 2);
				slept = task.sync();
				await reached.gate;
			}
			return swap(key, from, to);
		};
		expect(await a.sync()).toMatchObject({ status: "syncing" });
		woken.open();
		await slept;
		expect(uploads).toBe(1);
		await a.sync();
		expect(await a.issues()).toEqual([]);
		expect(await titles(await w.fresh())).toEqual([]);
	});

	it("a holder that died while the clock was ahead blocks nobody once it is right again", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const YEAR = 365 * 86_400_000;
		w.wait(YEAR);
		await buy(w, a, "Taxi");
		a.faults.crashIn = 3;
		await a.sync().catch(() => undefined);
		w.wait(-YEAR);
		await a.restart();
		expect(await a.sync()).toMatchObject({ status: "ok", sent: 1 });
	});

	it("a lease lost while a sync gives up answers syncing, and does not throw", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		await buy(w, a, "Taxi");
		const task = await a.second();
		let tries = 0;
		a.faults.writes = async () => {
			if (++tries === 8) {
				w.wait(LEASE_MS * 2);
				a.faults.writes = undefined;
				await task.sync();
			}
			throw Object.assign(new Error(), { status: 409, code: "conflict" });
		};
		expect(await a.sync()).toMatchObject({ status: "syncing" });
		expect(await a.sync()).toMatchObject({ status: "ok", issues: 0 });
		expect(await cash(w, a)).toBe("900");
	});

	it("an honest server is not accused of dropping an upload when a later one is stored with its answer lost", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const release = await w.backend.hold();
		await buy(w, a, "One");
		await a.sync();
		await buy(w, a, "Two");
		losesAnswer(w, a);
		await a.sync();
		await release();
		a.faults.writes = undefined;
		await a.sync();
		expect(await a.sync()).toMatchObject({ status: "ok", issues: 0 });
		expect(await titles(await w.fresh())).toEqual(["Lunch", "One", "Two"]);
	});

	it("nothing is said to be missing, and no half upload shown, when one lands between two pages and the feed lags", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		// The head comes first in the feed, the lunch last.
		const all = await w.pulled();
		const ends = [
			headId(p, w.keys),
			recordId(p, w.keys, "Expense", w.id.lunch),
		];
		const [first, last] = ends.map((id) => all.filter((r) => r.id === id));
		const rest = all.filter((r) => !ends.includes(r.id));
		await w.restore([...(first ?? []), ...rest, ...(last ?? [])]);
		await b.sync();
		const before = await a.rows();
		let release: (() => Promise<void>) | undefined;
		a.faults.changes = async (q) => {
			const page = await w.vault.changes(q);
			if (!release && page.hasMore) {
				release = await w.backend.hold();
				ok(await b.do("expenses.update", lunch(w, "Dinner")));
				await b.sync();
			}
			return page;
		};
		expect(await a.sync()).toMatchObject({ status: "syncing", issues: 0 });
		expect(release).toBeDefined();
		expect(await a.issues()).toEqual([]);
		expect(await a.rows()).toEqual(before);
		await release?.();
		expect(await a.sync()).toMatchObject({ status: "ok", issues: 0 });
		expect(await titles(a)).toEqual(["Dinner"]);
	});

	it("a server restored between two looks at it is not accused, though both met an upload halfway under the same head", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const all = await w.pulled();
		const ends = [
			headId(p, w.keys),
			recordId(p, w.keys, "Expense", w.id.lunch),
		];
		const [first, last] = ends.map((id) => all.filter((r) => r.id === id));
		const rest = all.filter((r) => !ends.includes(r.id));
		const backup = [...(first ?? []), ...rest, ...(last ?? [])];
		let release: (() => Promise<void>) | undefined;
		for (let look = 0; look < 3; look++) {
			await w.restore(backup);
			// Another phone each time, with nothing of its own to send again.
			const b = await w.fresh();
			let isMet = false;
			a.faults.changes = async (q) => {
				const page = await w.vault.changes(q);
				if (!isMet && page.hasMore) {
					isMet = true;
					release = await w.backend.hold();
					ok(await b.do("expenses.update", lunch(w, `Dinner ${look}`)));
					await b.sync();
				}
				return page;
			};
			await a.sync();
			expect(isMet).toBe(true);
			expect(await a.issues(), `look ${look}`).toEqual([]);
			await release?.();
		}
		a.faults.changes = undefined;
		expect(await a.sync()).toMatchObject({ status: "ok", issues: 0 });
	});

	it("a first pull after a cleared cache that goes on with nothing new is not taken for another period", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		await buy(w, a, "Taxi");
		let calls = 0;
		a.faults.changes = async (q) => {
			if (++calls === 2) throw new Error("offline");
			const page = await w.vault.changes(q);
			// The head is still held back, and later nothing else comes.
			return calls === 1
				? { ...page, records: page.records.slice(0, 1), hasMore: true }
				: { ...page, records: [], hasMore: false };
		};
		await a.wipeCache();
		expect(await a.sync()).toMatchObject({ status: "offline" });
		const next = await a.sync();
		expect(next).toMatchObject({ status: "syncing", issues: 0 });
		expect(next.otherPeriod).toBeUndefined();
		a.faults.changes = undefined;
		await a.wipeCache();
		expect(await a.sync()).toMatchObject({ status: "ok", sent: 1 });
	});

	it("a head seen before a restore says nothing of the records after it", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		ok(await a.do("expenses.update", lunch(w, "Mine")));
		losesAnswer(w, a);
		await a.sync();
		// The first pull after a cleared cache gets as far as the head.
		const head = (await w.pulled()).filter((r) => r.id === headId(p, w.keys));
		let calls = 0;
		a.faults.changes = async (q) => {
			if (++calls === 2) throw new Error("offline");
			return { ...(await w.vault.changes(q)), records: head, hasMore: true };
		};
		await a.wipeCache();
		expect(await a.sync()).toMatchObject({ status: "offline" });
		a.faults.changes = undefined;
		await w.restore(backup);
		ok(await b.do("expenses.update", lunch(w, "Theirs")));
		await b.sync();
		await a.sync();
		expect(await kinds(a)).toEqual(["overwritten"]);
		await a.sync();
		expect(await a.rows()).toEqual(await (await w.fresh()).rows());
	});

	it("keeping a lost record writes nothing over a head this phone cannot read", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const backup = await w.pulled();
		await buy(w, a, "Taxi");
		await a.sync();
		await w.restore(backup);
		await a.sync();
		const id = headId(p, w.keys);
		const now = (await w.pulled()).find((r) => r.id === id);
		const version = (now?.version ?? 0) + 1;
		const place = {
			userId: w.userId,
			recordId: id,
			version,
			...VAULT_ENTITIES.head,
		};
		// A newer app wrote the head in a form of its own.
		const sealed = sealRecord(p, w.keys.sealWith, place, 3, { new: "form" });
		const ciphertext = encodeSealed(sealed);
		await w.vault.writes({
			writes: [
				{ id, ...VAULT_ENTITIES.head, baseVersion: version - 1, ciphertext },
			],
		});
		await a.sync();
		const lost = (await a.issues()).find((i) => i.kind === "set_aside");
		ok(await a.retry(lost?.id as string));
		expect(await a.sync()).toMatchObject({ sent: 0 });
		expect((await w.pulled()).find((r) => r.id === id)?.ciphertext).toBe(
			ciphertext,
		);
		expect(await cash(w, a)).toBe("900");
	});

	it("an upload whose answer was lost is this phone's good copy, whatever became of its record before the next pull (seed 9300314)", async () => {
		const letGo = async (phone: Phone) => {
			for (const issue of await phone.issues())
				if ("discarding" in issue && issue.discarding === "gives_up")
					await phone.discard(issue.id);
			await phone.sync();
		};
		const givenUp = async (w: World) => letGo(await w.fresh());
		const edit = (w: World, phone: Phone, over: object) =>
			phone.do("expenses.update", { ...lunch(w, "Lunch"), ...over });
		const since: Record<
			string,
			(w: World, b: Phone, a: Phone) => Promise<unknown>
		> = {
			"given up": givenUp,
			"given up, and its own cache cleared": async (w, _b, a) => {
				await givenUp(w);
				await a.wipeCache();
			},
			"damaged, under another version": async () => {},
			"an older copy went back": (_w, b) => b.sync(),
			"an older copy went back and was changed": async (w, b) => {
				await b.sync();
				ok(await edit(w, b, { amount: "13" }));
				await b.sync();
			},
		};
		for (const [name, happens] of Object.entries(since))
			for (const isNew of [true, false]) {
				// Nobody else ever had an older copy of a new one.
				if (isNew && name.startsWith("an older")) continue;
				const w = await newWorld();
				const [a, b] = await w.phones(2);
				const id = isNew
					? (await buy(w, a, "Taxi")).expense.id
					: ok<{ expense: { id: string } }>(
							await edit(w, a, { title: "Dinner" }),
						).expense.id;
				losesAnswer(w, a);
				expect(await a.sync()).toMatchObject({ status: "offline" });
				const raised = name.startsWith("damaged") && { raised: true as const };
				const record = recordId(p, w.keys, "Expense", id);
				await w.backend.damage(record, { ...raised });
				await happens(w, b, a);
				for (const phone of [a, a, b, a]) await phone.sync();

				const what = `${name}, ${isNew ? "new" : "edited"}`;
				const isChanged = name.endsWith("changed");
				const all = isNew ? ["Lunch", "Taxi"] : ["Dinner"];
				const fresh = await w.fresh();
				for (const phone of [a, b, fresh])
					expect(await titles(phone), what).toEqual(
						isChanged ? ["Lunch"] : all,
					);
				// What somebody changed since stays, and the person is told what it lacks.
				// One that was given up was on no screen for a while, and still counted.
				const isAsked = isNew && name.startsWith("given up");
				expect(await kinds(a), what).toEqual(
					isChanged ? ["set_aside"] : isAsked ? ["check_balance"] : [],
				);
				for (const [stored, byLegs] of Object.values(await books(fresh)))
					expect(stored, what).toBe(byLegs);
			}
	});

	it("a newer copy than its own upload is not given up for it, when the head that names the upload comes late", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const c = await w.fresh();
		const [head, record] = [
			headId(p, w.keys),
			recordId(p, w.keys, "Expense", w.id.lunch),
		];
		ok(await a.do("expenses.update", lunch(w, "Dinner")));
		losesAnswer(w, a);
		await a.sync();
		await b.sync();
		await c.sync();
		ok(await c.do("expenses.update", lunch(w, "Supper")));
		await c.sync();
		// The phone takes Supper in under a head it cannot read. Then only it has that.
		await w.backend.damage(head);
		await a.sync();
		expect(await titles(a)).toEqual(["Supper"]);
		await w.backend.damage(record);
		await b.sync();
		await b.discard(head);
		await b.sync();
		await b.sync();
		expect(await titles(b)).toEqual(["Dinner"]);
		for (const phone of [a, b]) await phone.sync();
		for (const phone of [a, b, await w.fresh()])
			expect(await titles(phone)).toEqual(["Supper"]);
	});

	it("an upload no head names any more is known by its rows though one was given up: that goes back, and what was deleted since stays deleted (seed 12001226)", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const { expense } = await buy(w, a, "Taxi");
		const some = { from: w.id.cash, to: w.id.bank, amount: "30" };
		const { id } = ok<{ id: string }>(await a.do("transfers.create", some));
		losesAnswer(w, a);
		await a.sync();
		// The head goes back from a copy that is older than the upload.
		const head = headId(p, w.keys);
		await w.backend.damage(head);
		await b.sync();
		await b.discard(head);
		await b.sync();
		const [leg] = Object.entries(await b.rows()).find(
			([, { row }]) => row.transferId === id && row.accountId === w.id.bank,
		) as [string, unknown];
		ok(await b.do("expenses.delete", { params: { id: expense.id } }));
		await b.sync();
		await w.backend.damage(leg);
		const c = await w.fresh();
		await c.discard(leg);
		await c.sync();
		for (const phone of [a, a]) await phone.sync();
		const fresh = await w.fresh();
		expect(await titles(fresh)).toEqual(["Lunch"]);
		expect((await a.issues()).map((i) => i.kind)).not.toContain("refused");
		expect(Object.keys(await fresh.rows())).toContain(leg);
		expect(await cash(w, fresh)).toBe("970");
		expect(await balanceOf(fresh, w.id.bank)).toBe("1030");
	});

	it("an older head is said to be older, though it names an upload of this phone that was not settled", async () => {
		let isMet = false;
		for (let crashIn = 0; !isMet; crashIn++) {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			ok(await a.do("expenses.update", lunch(w, "Dinner")));
			losesAnswer(w, a);
			await a.sync();
			await b.sync();
			await buy(w, b, "Tea");
			await b.sync();
			const backup = await w.pulled();
			await buy(w, b, "Milk");
			await b.sync();
			const { version } = (await w.pulled()).find(
				({ id }) => id === headId(p, w.keys),
			) as { version: number };
			// The app dies once it has marked the newest head, before it settles.
			a.faults.crashIn = crashIn;
			await a.sync().catch(() => undefined);
			expect(a.faults.crashIn).toBeUndefined();
			const [[, vault] = ["", "{}"]] = await a.actions.entries("vault");
			const isMarked = JSON.parse(vault).mark === version;
			isMet = isMarked && (await a.actions.entries("batch:")).length > 0;
			if (!isMet) continue;
			await a.wipeCache();
			await w.restore(backup);
			await a.sync();
			expect(await kinds(a)).toEqual(["older"]);
		}
	});

	it("the copy a delete leaves for its undo is there wherever the app dies while it settles, also when no head names the upload", async () => {
		for (let crashIn = 0, isOver = false; !isOver; crashIn++) {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			const { undo } = ok<{ undo: string }>(
				await a.do("expenses.delete", { params: { id: w.id.lunch } }),
			);
			losesAnswer(w, a);
			await a.sync();
			// The head goes back from a copy that is older than the upload.
			const head = headId(p, w.keys);
			await w.backend.damage(head);
			await b.sync();
			await b.discard(head);
			await b.sync();
			a.faults.crashIn = crashIn;
			await a.sync().catch(() => undefined);
			isOver = a.faults.crashIn !== undefined;
			a.faults.crashIn = undefined;
			await a.restart();
			await a.sync();
			ok(await a.do("expenses.undo", { token: undo }));
			for (const phone of [a, b, a]) await phone.sync();
			expect(await kinds(a), String(crashIn)).toEqual([]);
			expect(await titles(b), String(crashIn)).toEqual(["Lunch"]);
		}
	});

	it("a delete that was stored is not listed as refused while the account waits to go back with a question on it (seed 9502327)", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const tea = await buy(w, a, "Tea");
		const { expense } = await buy(w, a, "Taxi");
		await a.sync();
		await b.sync();
		const leg = Object.entries(await a.rows()).find(
			([, { row }]) => row.expenseId === tea.expense.id,
		)?.[0] as string;
		ok(await a.do("expenses.delete", { params: { id: expense.id } }));
		losesAnswer(w, a);
		expect(await a.sync()).toMatchObject({ status: "offline" });
		const head = headId(p, w.keys);
		await w.backend.damage(head);
		// The rows are in, and no head says that they are this phone's.
		await a.sync();
		expect(await kinds(a)).toEqual(["altered"]);
		// The other phone writes the head again, and an older copy of the account.
		await w.backend.damage(recordId(p, w.keys, "AssetAccount", w.id.cash));
		await b.sync();
		await b.discard(head);
		await b.sync();
		// A new one gives up an entry of it, which leaves the balance unexplained.
		await w.backend.damage(leg);
		const c = await w.fresh();
		await c.discard(leg);
		await c.sync();
		await a.sync();
		expect(await kinds(a)).toEqual(["check_balance"]);
		const fresh = await w.fresh();
		expect(await titles(a)).toEqual(["Lunch", "Tea"]);
		expect(await titles(fresh)).toEqual(["Lunch", "Tea"]);
		expect(await cash(w, fresh)).toBe("900");
	});

	it("an old try of an upload is not taken for the one that was stored on the same head after a restore (seed 9600878)", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		ok(await b.do("categories.update", { id: w.id.red, name: "Rojo" }));
		await b.sync();
		await a.sync();
		// Two actions are tried on this head, and never get there.
		const { expense } = await buy(w, a, "Taxi");
		await buy(w, a, "Tea");
		a.faults.writes = async () => {
			throw new Error("offline");
		};
		await a.sync();
		a.faults.writes = undefined;
		// The restored server takes them on the head before it.
		await w.restore(backup);
		expect(await a.sync()).toMatchObject({ status: "ok" });
		for (const { id } of await a.issues()) await a.discard(id);
		await b.sync();
		for (const { id } of await b.issues()) await b.discard(id);
		const tried = (await a.actions.entries("batch:")).length;
		expect(tried).toBeGreaterThan(0);
		// And the delete on the same one as the try.
		ok(await a.do("expenses.delete", { params: { id: expense.id } }));
		losesAnswer(w, a);
		expect(await a.sync()).toMatchObject({ status: "offline" });
		const bases = (await a.actions.entries("batch:")).map(
			([, text]) => JSON.parse(text).base,
		);
		expect(bases).toHaveLength(tried + 1);
		expect(new Set(bases).size).toBe(1);
		// Then the head is damaged, and written again by a phone that knows neither.
		const head = headId(p, w.keys);
		await w.backend.damage(head);
		await b.sync();
		await b.discard(head);
		await b.sync();
		await a.sync();
		expect(await kinds(a)).toEqual([]);
		expect(await titles(a)).toEqual(["Lunch", "Tea"]);
		expect(await titles(await w.fresh())).toEqual(["Lunch", "Tea"]);
	});

	it("a crash while actions that come to nothing are settled lists none of them", async () => {
		for (let crashIn = 0; ; crashIn++) {
			const w = await newWorld();
			const [a] = await w.phones(1);
			const taxi = await buy(w, a, "Taxi");
			ok(await a.do("expenses.undo", { token: taxi.undo }));
			a.faults.crashIn = crashIn;
			await a.sync().catch((error) => {
				if (!(error instanceof Crash)) throw error;
			});
			const unused = a.faults.crashIn !== undefined;
			a.faults.crashIn = undefined;
			await a.restart();
			// Shown right before the next sync too.
			expect(await cash(w, a), `step ${crashIn}`).toBe("1000");
			expect(await a.sync(), `step ${crashIn}`).toMatchObject({ issues: 0 });
			expect(await cash(w, a), `step ${crashIn}`).toBe("1000");
			if (unused) break;
		}
	}, 60_000);

	it("a key answers the same after its action was undone or its refusal let go, and books nothing again", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const taxi = w.action("expenses.create", spend(w, "Taxi", "100"));
		const told = await a.store.write(taxi);
		ok(
			await a.do("expenses.undo", {
				token: ok<{ undo: string }>(told).undo,
			}),
		);
		await a.sync();
		// The outbox had not heard the answer yet.
		expect(await a.store.write(taxi)).toEqual(told);
		await a.restart();
		expect(await a.store.write(taxi)).toEqual(told);
		const bus = w.action("expenses.create", spend(w, "Bus", "5"));
		ok(await a.store.write(bus));
		a.faults.refuse = true;
		await a.sync();
		a.faults.refuse = false;
		await a.discard(bus.key);
		await a.restart();
		expect(await a.store.write(bus)).toMatchObject({
			error: { code: "moody" },
		});
		await a.sync();
		expect(await titles(await w.fresh())).toEqual(["Lunch"]);
	});

	it("a sync asked for while one is running starts after it, so it shows what was written in between", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		let second: Promise<unknown> | undefined;
		a.faults.writes = async (batch) => {
			a.faults.writes = undefined;
			await buy(w, a, "Tea", "10");
			second = a.sync();
			return w.vault.writes(batch);
		};
		await buy(w, a, "Taxi");
		await a.sync();
		await second;
		expect(await titles(await w.fresh())).toEqual(["Lunch", "Taxi", "Tea"]);
	});

	it("an account two phones changed is deleted without a word about the balance the other one moved", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		await buy(w, b, "Taxi");
		ok(await a.do("accounts.delete", { id: w.id.cash }));
		await b.sync();
		await a.sync();
		await b.sync();
		expect([...(await a.issues()), ...(await b.issues())]).toEqual([]);
		expect(await b.rows()).toEqual(await a.rows());
		expect(Object.keys(await books(a))).toEqual([w.id.bank]);
	});

	it("an undo that was sent cannot be used again", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const gone = ok<{ undo: string }>(
			await a.do("expenses.delete", { params: { id: w.id.lunch } }),
		);
		await a.sync();
		ok(await a.do("expenses.undo", { token: gone.undo }));
		await a.sync();
		expect(await a.do("expenses.undo", { token: gone.undo })).toMatchObject({
			error: { code: "undo_not_valid" },
		});
	});

	it("an upload this phone took in before the server was restored is listed, not sent again", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const backup = await w.pulled();
		const taxi = await buy(w, a, "Taxi");
		losesAnswer(w, a);
		await a.sync();
		// The pull that names it is stored, and the app stops before it is settled.
		const { swap } = a.actions;
		a.actions.swap = async (key, from, to) => {
			if (key === "vault") throw new Crash("stopped");
			return swap(key, from, to);
		};
		await a.sync().catch(() => undefined);
		a.actions.swap = swap;
		expect(await a.actions.keys("batch:")).toHaveLength(1);
		// Restored from before it, and holding a record back, so it is not adopted.
		const lunchId = recordId(p, w.keys, "Expense", w.id.lunch);
		await w.restore(backup);
		a.faults.changes = async (q) => {
			const page = await w.vault.changes(q);
			return { ...page, records: page.records.filter((r) => r.id !== lunchId) };
		};
		await a.restart();
		for (let n = 0; n < 2; n++) await a.sync();
		// It is what the phone had confirmed, so it is listed and not sent again.
		expect(await countUnsent(a.actions)).toBe(0);
		expect(await a.issues()).toContainEqual(
			expect.objectContaining({ kind: "missing", rowId: taxi.expense.id }),
		);
		a.faults.changes = undefined;
		for (let n = 0; n < 2; n++) {
			for (const issue of await a.issues()) await a.retry(issue.id);
			await a.sync();
		}
		expect(await titles(await w.fresh())).toEqual(["Lunch", "Taxi"]);
	});

	it("an upload whose rows never all came in is sent again after a restore, whatever head this phone remembers", async () => {
		for (const what of ["a row held back", "a first pull cut off"]) {
			const w = await newWorld();
			const [a] = await w.phones(1);
			const backup = await w.pulled();
			const { expense } = await buy(w, a, "Taxi");
			losesAnswer(w, a);
			await a.sync();
			const hidden = recordId(p, w.keys, "Expense", expense.id);
			const isCut = what.startsWith("a first");
			if (isCut) await a.wipeCache();
			// The pull that names it is stored, and the app stops before it is settled.
			let asked = 0;
			a.faults.changes = async (q) => {
				if (isCut && asked++ > 0) throw new Error("offline");
				const page = isCut
					? { ...(await w.vault.changes(q)), hasMore: true }
					: await w.vault.changes(q);
				if (isCut) return page;
				const records = page.records.filter(({ id }) => id !== hidden);
				return { ...page, records };
			};
			w.backend.pageSize = 100;
			const { swap } = a.actions;
			a.actions.swap = async (key, from, to) => {
				if (key === "vault" && !isCut) throw new Crash("stopped");
				return swap(key, from, to);
			};
			await a.sync().catch(() => undefined);
			a.actions.swap = swap;
			a.faults.changes = undefined;
			expect(await a.actions.entries("batch:"), what).toHaveLength(1);
			await w.restore(backup);
			await a.restart();
			for (let n = 0; n < 2; n++) await a.sync();
			expect(await titles(await w.fresh()), what).toEqual(["Lunch", "Taxi"]);
		}
	});

	it("wherever the app dies while it settles an edit that was refused and its undo, nobody is told of an undo that failed", async () => {
		for (let crashIn = 0; crashIn < 16; crashIn++) {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			const { undo } = ok<{ undo: string }>(
				await a.do("expenses.update", lunch(w, "Dinner")),
			);
			ok(await a.do("expenses.undo", { token: undo }));
			ok(await b.do("expenses.delete", { params: { id: w.id.lunch } }));
			await b.sync();
			a.faults.crashIn = crashIn;
			await a.sync().catch(() => undefined);
			a.faults.crashIn = undefined;
			await a.restart();
			await a.sync();
			expect(await a.issues(), String(crashIn)).toEqual([]);
			expect(await countUnsent(a.actions), String(crashIn)).toBe(0);
		}
	}, 120_000);
}
