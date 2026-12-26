/**
 * What a phone sends: each action once and whole, through restarts, crashes,
 * lost answers, conflicts and limits.
 */
import {
	VAULT_MAX_WRITES,
	type VaultWritesDto,
} from "@retrospend/api-contract/vault";
import { expect, it } from "vitest";
import { countUnsent } from "../../src/action-log";
import { memoryStore } from "../../src/memory";
import { pullPages } from "../../src/pull";
import { headId, recordId } from "../../src/records";
import type { DurableStore } from "../../src/types";
import { Crash, type NewWorld, ok, type Phone, p, type World } from "../world";

const spend = (w: World, title: string, amount: string) =>
	w.action("expenses.create", {
		title,
		amount,
		currency: "ARS",
		date: "2026-12-24",
		accountId: w.id.cash,
	});
const cash = (w: World, phone: Phone) =>
	phone.read<string>("accounts.balance", { id: w.id.cash });
/** The app dies wherever it is; the next start goes on with what it kept. */
const dies = (work: Promise<unknown>) =>
	work.catch((error) => {
		if (!(error instanceof Crash)) throw error;
	});

export function pushSuite(newWorld: NewWorld) {
	it("P17: an offline phone keeps its writes through a restart and sends them once", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		a.faults.changes = a.faults.writes = async () => {
			throw new Error("offline");
		};
		ok(await a.store.write(spend(w, "Taxi", "100")));
		ok(await a.store.write(spend(w, "Tea", "50")));
		expect(await a.sync()).toMatchObject({ status: "offline", sent: 0 });
		await a.restart();
		expect(await cash(w, a)).toBe("850");

		a.faults.changes = a.faults.writes = undefined;
		expect(await a.sync()).toMatchObject({ status: "ok", sent: 2 });
		expect(await a.sync()).toMatchObject({ status: "ok", sent: 0 });
		await b.sync();
		expect(await cash(w, b)).toBe("850");
		expect(await b.rows()).toEqual(await a.rows());
	});

	it("lists an action it is told of without running it, through a restart, until the person decides", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const [taxi, tea] = [spend(w, "Taxi", "100"), spend(w, "Tea", "50")];
		const error = { code: "answer_expired", status: 409 };
		let told = 0;
		a.store.onChange(() => told++);
		for (const action of [taxi, tea]) await a.store.report(action, error);
		expect(told).toBe(2);
		await a.restart();
		const listed = await a.issues();
		expect(listed).toHaveLength(2);
		for (const action of [taxi, tea])
			expect(listed).toContainEqual({
				id: action.key,
				kind: "refused",
				action,
				error,
			});
		expect(await a.sync()).toMatchObject({ status: "ok", sent: 0, issues: 2 });
		expect(await cash(w, a)).toBe("1000");
		ok(await a.retry(taxi.key));
		await a.discard(tea.key);
		expect(await a.issues()).toEqual([]);
		expect(await a.sync()).toMatchObject({ status: "ok", sent: 1 });
		expect(await cash(w, a)).toBe("900");
	});

	it("P18: an upload whose answer was lost is settled as sent, even after another phone wrote", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const taxi = spend(w, "Taxi", "100");
		ok(await a.store.write(taxi));
		a.faults.writes = async (batch) => {
			await w.vault.writes(batch);
			throw new Error("the connection dropped");
		};
		expect(await a.sync()).toMatchObject({ status: "offline", sent: 0 });
		a.faults.writes = undefined;
		await b.sync();
		ok(await b.store.write(spend(w, "Tea", "50")));
		expect(await b.sync()).toMatchObject({ sent: 1 });

		await a.restart();
		expect(await a.sync()).toMatchObject({ status: "ok", sent: 1, issues: 0 });
		expect(await cash(w, a)).toBe("850");
		expect(await a.actions.keys("batch:")).toEqual([]);
		expect(await (await w.fresh()).rows()).toEqual(await a.rows());
	});

	it("P18: an upload that arrives after its retry was made is still counted once", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		ok(await a.store.write(spend(w, "Taxi", "100")));
		let late: VaultWritesDto | undefined;
		a.faults.writes = async (batch) => {
			late = batch;
			throw new Error("no answer yet");
		};
		await a.sync();
		ok(await a.store.write(spend(w, "Tea", "50")));
		// The retry is on its way when the first upload lands.
		a.faults.writes = async (batch) => {
			a.faults.writes = undefined;
			await w.vault.writes(late as VaultWritesDto);
			return w.vault.writes(batch);
		};
		expect(await a.sync()).toMatchObject({ status: "ok", sent: 2 });
		expect(await cash(w, a)).toBe("850");
		expect(await cash(w, await w.fresh())).toBe("850");
	});

	it("a double tap books once and gets the same answer, also after a restart and after it was sent", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const taxi = spend(w, "Taxi", "100");
		const [first, second] = await Promise.all([
			a.store.write(taxi),
			a.store.write(taxi),
		]);
		expect(second).toEqual(first);
		await a.restart();
		expect(await a.store.write(taxi)).toEqual(first);
		await a.sync();
		expect(await a.store.write(taxi)).toEqual(first);
		await a.restart();
		expect(await a.store.write(taxi)).toEqual(first);
		expect(await cash(w, a)).toBe("900");
		expect(await a.sync()).toMatchObject({ sent: 0 });
	});

	it("a crash before any step of a write or a sync never books twice and loses nothing", async () => {
		let steps = 0;
		for (let crashIn = 0; ; crashIn++) {
			const w = await newWorld();
			const [a] = await w.phones(1);
			const actions = [spend(w, "Taxi", "100"), spend(w, "Tea", "50")];
			a.faults.crashIn = crashIn;
			// What the outbox does: the same keys again until each has an answer.
			for (let start = 0; start < 2; start++) {
				await dies(
					(async () => {
						for (const one of actions) {
							ok(await a.store.write(one));
							await a.sync();
						}
					})(),
				);
				if (a.faults.crashIn !== undefined) break;
				await a.restart();
				// Never twice on the screen either, before any sync.
				expect(["1000", "900", "850"]).toContain(await cash(w, a));
			}
			const unused = a.faults.crashIn !== undefined;
			a.faults.crashIn = undefined;
			expect(await a.sync(), `step ${crashIn}`).toMatchObject({ issues: 0 });
			expect(await cash(w, a), `step ${crashIn}`).toBe("850");
			expect(await a.actions.keys("batch:"), `step ${crashIn}`).toEqual([]);
			const fresh = await w.fresh();
			expect(await fresh.rows(), `step ${crashIn}`).toEqual(await a.rows());
			if (unused) break;
			steps++;
		}
		expect(steps).toBeGreaterThan(15);
	}, 120_000);

	it("unsent writes survive a session end, a failed disk write and an unreadable row, and answer their keys after", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const taxi = spend(w, "Taxi", "100");
		ok(await a.store.write(taxi));
		// A write the disk refused is never answered as saved, and leaves the others.
		a.faults.fullDisk = true;
		const tea = spend(w, "Tea", "50");
		await expect(a.store.write(tea)).rejects.toThrow("disk full");
		a.faults.fullDisk = false;
		expect(await cash(w, a)).toBe("900");
		ok(await a.store.write(tea));

		// The session ends: a 401, then the account keys and the cache are wiped.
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

		// Signed in again; one record no longer opens.
		a.unlock();
		const lunch = recordId(p, w.keys, "Expense", w.id.lunch);
		a.faults.changes = async (q) => {
			const page = await w.vault.changes(q);
			const records = page.records.map((r) =>
				r.id === lunch ? { ...r, version: r.version + 1 } : r,
			);
			return { ...page, records };
		};
		expect(await a.do("expenses.get", {})).toMatchObject({
			error: { code: "not_ready" },
		});
		expect(await a.sync()).toMatchObject({ status: "ok", sent: 2, issues: 1 });
		for (const one of [taxi, tea]) ok(await a.store.write(one));
		expect(await a.sync()).toMatchObject({ status: "ok", sent: 0 });
		// The version it was given is not what its head says of the record.
		expect(await b.sync()).toMatchObject({ status: "ok", issues: 0 });
		expect(await cash(w, b)).toBe("850");
	});

	it("keys wiped in the middle of a sync name and seal nothing", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		ok(await a.store.write(spend(w, "Taxi", "100")));
		// While the pull is on its way the holder forgets the keys and zeroes them.
		a.faults.changes = async (q) => {
			const page = await w.vault.changes(q);
			a.lock();
			return page;
		};
		a.faults.writes = async () => expect.unreachable();
		expect(await a.sync()).toMatchObject({
			status: "locked",
			sent: 0,
			issues: 0,
		});
		a.faults.changes = a.faults.writes = undefined;
		a.unlock();
		expect(await a.sync()).toMatchObject({ status: "ok", sent: 1, issues: 0 });
		expect(await cash(w, await w.fresh())).toBe("900");
	});

	it("a conflict waits, pulls and runs the actions again; 429 waits as long as it says", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		ok(await b.store.write(spend(w, "Tea", "50")));
		ok(await a.store.write(spend(w, "Taxi", "100")));
		const waits: number[] = [];
		const { sleep } = w.baseHost;
		w.baseHost.sleep = async (ms?: number) => {
			waits.push(ms as number);
			await sleep();
		};
		await a.restart();
		const errors = [
			{ status: 429, code: "rate_limited", data: { retryAfter: 7 } },
		];
		a.faults.writes = async (batch) => {
			const error = errors.shift();
			if (error) throw Object.assign(new Error(), error);
			// The other phone gets in first.
			a.faults.writes = undefined;
			await b.sync();
			return w.vault.writes(batch);
		};
		expect(await a.sync()).toMatchObject({ status: "ok", sent: 1 });
		expect(waits.slice(0, 2)).toEqual([7000, 1000]);
		expect(await cash(w, a)).toBe("850");

		// A server that always conflicts is given up on, and the write stays.
		ok(await a.store.write(spend(w, "Pie", "1")));
		let tries = 0;
		a.faults.writes = async () => {
			tries++;
			throw Object.assign(new Error(), { status: 409, code: "conflict" });
		};
		expect(await a.sync()).toMatchObject({ status: "syncing", sent: 0 });
		expect(tries).toBe(8);
		a.faults.writes = undefined;
		expect(await a.sync()).toMatchObject({ sent: 1 });
	});

	it("an account that is full keeps every change on the phone, asks once a sync, and sends them once there is room", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		ok(await b.store.write(spend(w, "Tea", "50")));
		await b.sync();
		ok(await a.store.write(spend(w, "Taxi", "100")));
		let tries = 0;
		a.faults.writes = async () => {
			tries++;
			throw Object.assign(new Error(), { status: 409, code: "vault_full" });
		};
		const full = { status: "full", sent: 0, issues: 0 };
		expect(await a.sync()).toMatchObject(full);
		expect(tries).toBe(1);
		// What the server has came in all the same.
		expect(await cash(w, a)).toBe("850");
		await a.restart();
		ok(await a.store.write(spend(w, "Pie", "1")));
		expect(await a.sync()).toMatchObject(full);
		expect(tries).toBe(2);
		expect(await countUnsent(a.actions)).toBe(2);
		expect(await cash(w, a)).toBe("849");

		a.faults.writes = undefined;
		expect(await a.sync()).toMatchObject({ status: "ok", sent: 2, issues: 0 });
		expect(await countUnsent(a.actions)).toBe(0);
		expect(await cash(w, await w.fresh())).toBe("849");
	});

	it("a version the server lied about does not block the phone for good", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const { wires: old } = await pullPages(w, undefined);
		ok(await a.store.write(spend(w, "Taxi", "100")));
		await a.sync();
		a.faults.changes = async (q) => ({
			...(await w.vault.changes(q)),
			records: old,
		});
		await a.sync();
		a.faults.changes = undefined;
		ok(await a.store.write(spend(w, "Tea", "50")));
		expect(await a.sync()).toMatchObject({ status: "syncing", sent: 0 });
		expect(await a.sync()).toMatchObject({ status: "ok", sent: 1, issues: 0 });
		expect(await cash(w, await w.fresh())).toBe("850");
	});

	it("an undo works after a crash at any step of the sync that sent the action", async () => {
		for (let crashIn = 0; ; crashIn++) {
			const w = await newWorld();
			const [a] = await w.phones(1);
			const gone = ok<{ undo: string }>(
				await a.do("expenses.delete", { params: { id: w.id.lunch } }),
			);
			a.faults.crashIn = crashIn;
			await dies(a.sync());
			const unused = a.faults.crashIn !== undefined;
			a.faults.crashIn = undefined;
			await a.restart();
			ok(await a.do("expenses.undo", { token: gone.undo }));
			expect(await a.sync(), `step ${crashIn}`).toMatchObject({ issues: 0 });
			const lunch = { id: w.id.lunch };
			expect(await (await w.fresh()).read("expenses.get", lunch)).toMatchObject(
				{ title: "Lunch" },
			);
			if (unused) break;
		}
	}, 60_000);

	it("a sync the disk stopped at any write leaves no stale rows on the screen", async () => {
		for (let diskIn = 0; ; diskIn++) {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			ok(await a.store.write(spend(w, "Taxi", "100")));
			ok(await b.store.write(spend(w, "Tea", "50")));
			await b.sync();
			a.faults.diskIn = diskIn;
			// A screen that asks right as the disk refuses is answered from what is left.
			const asked: Promise<string>[] = [];
			a.faults.nap = async () => {
				if (a.faults.diskIn === 0) asked.push(cash(w, a));
			};
			const failed = await a.sync().then(
				() => false,
				(error) => /disk full/.test(String(error)),
			);
			a.faults.diskIn = a.faults.nap = undefined;
			for (const answer of await Promise.all(asked))
				expect(["900", "850"], `write ${diskIn}`).toContain(answer);
			// The pull is in or it is not; the write shows once either way.
			const shown = await cash(w, a);
			expect(["900", "850"], `write ${diskIn}`).toContain(shown);
			await a.restart();
			expect(await cash(w, a), `write ${diskIn}`).toBe(shown);
			expect(await a.sync()).toMatchObject({ status: "ok", issues: 0 });
			expect(await cash(w, a), `write ${diskIn}`).toBe("850");
			expect(await a.rows()).toEqual(await (await w.fresh()).rows());
			if (!failed && diskIn > 5) break;
		}
	}, 60_000);

	it("a job the newer rows refuse is dropped without an issue, a person's action is not", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const move = (id: string, amount: string) => ({
			id,
			fromEnvelopeId: w.id.food,
			toEnvelopeId: w.id.fun,
			amount,
		});
		ok(await b.do("budget.move", move("b", "60")));
		await b.sync();
		const mine = w.action("budget.move", move("mine", "45"));
		expect(await a.store.answerTo(mine.key)).toBeNull();
		const told = ok(await a.store.write(mine));
		expect(await a.store.answerTo(mine.key)).toEqual({
			ok: true,
			value: told,
		});
		ok(await a.do("budget.move", move("job", "50"), { job: "close" }));
		expect(await a.sync()).toMatchObject({ status: "ok", sent: 0, issues: 1 });
		const [issue] = await a.issues();
		expect(issue).toMatchObject({ id: mine.key, kind: "refused" });
		// The same key does not run again behind the person's back.
		for (const again of [a.store.write(mine), a.store.answerTo(mine.key)])
			expect(await again).toMatchObject({
				error: { code: "not_enough_left" },
			});
		ok(
			await b.do("budget.move", {
				...move("back", "60"),
				fromEnvelopeId: w.id.fun,
				toEnvelopeId: w.id.food,
			}),
		);
		await b.sync();
		await a.sync();
		expect(await a.store.write(mine)).toMatchObject({ ok: false });
		// Asked to, it does.
		ok(await a.retry(mine.key));
		expect(await a.sync()).toMatchObject({ sent: 1, issues: 0 });
	});

	it("nothing is sent over a head record this phone cannot read, until it is set aside", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const head = headId(p, w.keys);
		ok(await b.store.write(spend(w, "Tea", "50")));
		await b.sync();
		a.faults.changes = async (q) => {
			const page = await w.vault.changes(q);
			const records = page.records.map((r) =>
				r.id === head ? { ...r, ciphertext: null } : r,
			);
			return { ...page, records };
		};
		a.faults.writes = async () => expect.unreachable();
		ok(await a.store.write(spend(w, "Taxi", "100")));
		expect(await a.sync()).toMatchObject({ status: "ok", sent: 0, issues: 1 });
		expect(await cash(w, a)).toBe("850");
		a.faults.changes = a.faults.writes = undefined;
		await a.discard(head);
		expect(await a.sync()).toMatchObject({ sent: 1, issues: 0 });
		expect(await cash(w, await w.fresh())).toBe("850");
	});

	/** Rows of almost 1 MB: 27 fit in an upload. */
	const LONG = "x".repeat(900_000);

	it("an action is never split across uploads, and one just above what an upload holds is refused with a clear code", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		w.backend.pageSize = 1000;
		const load = (count: number, first: string, note?: string) =>
			a.do("imports.confirm", { count, first, note });
		ok(await load(15, "one", LONG));
		ok(await load(15, "two", LONG));
		const sizes: number[] = [];
		a.faults.writes = async (batch) => {
			sizes.push(batch.writes.length);
			return w.vault.writes(batch);
		};
		expect(await a.sync()).toMatchObject({ status: "ok", sent: 2 });
		expect(sizes).toEqual([16, 16]);
		const tooLarge = { ok: false, error: { code: "too_large", status: 413 } };
		expect(await load(28, "wide", LONG)).toEqual(tooLarge);
		expect(await load(1, "longer", "x".repeat(1_100_000))).toEqual(tooLarge);
		// The head is a write too.
		expect(await load(VAULT_MAX_WRITES, "many")).toEqual(tooLarge);
		ok(await load(VAULT_MAX_WRITES - 1, "most"));
		expect(await a.sync()).toMatchObject({ status: "ok", sent: 1, issues: 0 });
		expect(sizes).toEqual([16, 16, VAULT_MAX_WRITES]);
	}, 120_000);

	it("an action that grew past an upload on newer rows is listed, and the ones after it still go", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		ok(await a.do("imports.confirm", { count: 2, first: "row", note: LONG }));
		ok(await a.store.write(spend(w, "Tea", "50")));
		// The stored action asks for more now, as one over newer rows can.
		const [key = ""] = await a.kept();
		const stored = (await a.actions.get(key)) as string;
		await a.actions.set(key, stored.replace('"count":2', '"count":28'));
		await a.restart();
		expect(await a.sync()).toMatchObject({ status: "ok", sent: 1, issues: 1 });
		expect(await a.issues()).toMatchObject([
			{
				kind: "refused",
				error: { code: "too_large" },
				action: { input: { count: 28 } },
			},
		]);
		expect(await cash(w, await w.fresh())).toBe("950");
	});

	it("a refused action is not kept, a handler that throws leaves nothing, and a row that must stay plain is refused", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const before = await a.rows();
		expect(
			await a.do("budget.move", {
				id: "m1",
				fromEnvelopeId: w.id.food,
				toEnvelopeId: w.id.fun,
				amount: "101",
			}),
		).toEqual({ ok: false, error: { code: "not_enough_left", status: 409 } });
		expect(await a.do("boom.now", {})).toMatchObject({
			error: { code: "internal" },
		});
		expect(
			await a.do("settings.update", { homeCurrency: "EUR" }),
		).toMatchObject({
			error: { code: "not_sealed" },
		});
		expect(await a.kept()).toEqual([]);
		expect(await a.sync()).toMatchObject({ sent: 0, issues: 0 });
		expect(await a.rows()).toEqual(before);
		expect(await cash(w, a)).toBe("1000");
		expect(a.warned.join()).not.toMatch(/Lunch|1000|EUR/);
	});

	it("counts a retried change once when the app dies before its refusal is dropped", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const taxi = spend(w, "Taxi", "100");
		await a.store.report(taxi, { code: "answer_expired", status: 409 });
		expect(await countUnsent(a.actions)).toBe(1);
		const { delete: drop } = a.actions;
		a.actions.delete = async (key) => {
			if (key.startsWith("issue:")) throw new Crash("stopped");
			return drop(key);
		};
		await a.retry(taxi.key).catch(() => undefined);
		a.actions.delete = drop;
		// Both are there: the action waits, and its refusal was never dropped.
		expect(await a.kept()).toHaveLength(1);
		expect(await a.actions.keys("issue:")).toHaveLength(1);
		expect(await countUnsent(a.actions)).toBe(1);
		await a.restart();
		await a.sync();
		expect(await countUnsent(a.actions)).toBe(0);
	});

	const entry = (key: string, more: object = {}) =>
		JSON.stringify({ n: 1, action: { key }, ...more });
	const refusal = (id: string) => JSON.stringify({ id, kind: "refused" });
	/** `change` happens right after the named list was first read. */
	const changing = (
		store: DurableStore,
		name: string,
		change: () => unknown,
	) => {
		let isDone = false;
		return {
			get: (key: string) => store.get(key),
			keys: async (under: string) => {
				const keys = await store.keys(under);
				if (under === name && !isDone) {
					isDone = true;
					await change();
				}
				return keys;
			},
		};
	};

	it.each(["action", "issue", "aside"])(
		"never counts too few while a sync refuses a change or a retry takes it up again (after the %s list)",
		async (name) => {
			const waiting = memoryStore();
			await waiting.set("action:000000000001", entry("k"));
			const refuse = async () => {
				await waiting.set("issue:k", refusal("k"));
				await waiting.set("action:000000000001", entry("k", { sentAt: 1 }));
			};
			expect(await countUnsent(changing(waiting, name, refuse))).toBe(1);

			const refused = memoryStore();
			await refused.set("issue:k", refusal("k"));
			const retry = async () => {
				await refused.set("action:000000000001", entry("k"));
				await refused.delete("issue:k");
			};
			expect(await countUnsent(changing(refused, name, retry))).toBe(1);
		},
	);

	it("never says nothing is unsent of a store that will not hold still", async () => {
		const store = memoryStore();
		let n = 0;
		const restless = {
			get: async () => JSON.stringify({ gone: n++ }),
			keys: async (under: string) =>
				under === "action" ? ["action:000000000001"] : store.keys(under),
		};
		expect(await countUnsent(restless)).toBe(1);
	});

	it("counts a retried undo with its refusal still there once", async () => {
		const store = memoryStore();
		await store.set(
			"action:000000000001",
			entry("k", { undoes: { key: "x" } }),
		);
		await store.set("issue:k", refusal("k"));
		expect(await countUnsent(store)).toBe(1);
	});

	it("counts what only this phone has", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const lunch = (title: string) => ({
			id: w.id.lunch,
			title,
			amount: "12.50",
			currency: "ARS",
			date: "2026-12-23",
		});
		expect(await countUnsent(a.actions)).toBe(0);
		ok(await a.do("expenses.update", lunch("Mine")));
		expect(await countUnsent(a.actions)).toBe(1);
		ok(await b.do("expenses.delete", { params: { id: w.id.lunch } }));
		await b.sync();
		await a.sync();
		// Refused by the newer rows and still undecided.
		expect(await a.issues()).toMatchObject([{ kind: "refused" }]);
		expect(await countUnsent(a.actions)).toBe(1);
	});
}
