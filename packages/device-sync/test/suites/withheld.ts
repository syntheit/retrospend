/** What a phone does when the server gives less than the vault holds, or older. */
import { expect, it } from "vitest";
import { headId, recordId } from "../../src/records";
import {
	type NewWorld,
	ok,
	type Phone,
	p,
	type Vault,
	type World,
} from "../world";

const spend = (w: World, title: string) => ({
	title,
	amount: "100",
	currency: "ARS",
	date: "2026-12-24",
	accountId: w.id.cash,
});
const kinds = async (phone: Phone) =>
	(await phone.issues()).map((i) => i.kind).sort();
type Records = Awaited<ReturnType<Vault["changes"]>>["records"];
/** The vault as a server that rewrites every page gives it. */
const giving =
	(w: World, change: (records: Records) => Records): Vault["changes"] =>
	async (q) => {
		const page = await w.vault.changes(q);
		return { ...page, records: change(page.records) };
	};
const made = async (phone: Phone, w: World, title: string) =>
	ok<{ expense: { id: string } }>(
		await phone.do("expenses.create", spend(w, title)),
	).expense.id;
const cash = (w: World, phone: Phone) =>
	phone.read<string>("accounts.balance", { id: w.id.cash });

export function withheldSuite(newWorld: NewWorld) {
	it("P57: a record the server holds back is noticed and listed once the phone is given a head that counts it, one that syncs and a new one", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const id = recordId(p, w.keys, "Expense", await made(a, w, "Taxi"));
		await a.sync();
		const hidden = giving(w, (all) => all.filter((r) => r.id !== id));
		const fresh = w.phone();
		await fresh.restart();
		for (const phone of [b, fresh]) {
			const asked: (string | undefined)[] = [];
			phone.faults.changes = async (q) => {
				asked.push(q.cursor);
				return hidden(q);
			};
			await phone.sync();
			expect(await phone.issues()).toEqual([
				{
					id: headId(p, w.keys),
					kind: "withheld",
					isHead: true,
					discarding: "refused",
					mayLeave: true,
				},
			]);
			// The whole vault was asked for again before saying so.
			expect(asked.slice(1)).toContain(undefined);
			// What it holds is still shown.
			expect(
				await phone.read("expenses.get", { id: w.id.lunch }),
			).toMatchObject({ title: "Lunch" });
			// Its own writes go on, and do not cover it up.
			await made(phone, w, "Tea");
			expect(await phone.sync()).toMatchObject({ status: "ok", sent: 1 });
			expect(await kinds(phone)).toEqual(["withheld"]);
			await phone.restart();
			expect(await kinds(phone)).toEqual(["withheld"]);
			// Given at last, it is taken back.
			phone.faults.changes = undefined;
			await phone.retry(headId(p, w.keys));
			expect(await phone.sync()).toMatchObject({ status: "ok", issues: 0 });
		}
		await b.sync();
		expect(await b.rows()).toEqual(await (await w.fresh()).rows());
	});

	it("a deletion the server holds back is noticed and listed once the phone is given a head that counts it", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const lunch = recordId(p, w.keys, "Expense", w.id.lunch);
		const old = (await w.pulled()).filter((r) => r.id === lunch);
		ok(await a.do("expenses.delete", { params: { id: w.id.lunch } }));
		await a.sync();
		// The row still shown as it was, or no word of it at all.
		for (const instead of [old, []]) {
			const phone = instead === old ? b : w.phone();
			phone.faults.changes = giving(w, (all) =>
				all.flatMap((r) => (r.id === lunch ? instead : [r])),
			);
			if (phone !== b) await phone.restart();
			await phone.sync();
			expect(await kinds(phone)).toEqual(["withheld"]);
		}
		expect(await b.read("expenses.get", { id: w.id.lunch })).toBeDefined();
	});

	it("an old copy of a record is noticed and listed once the phone is given a head that counts the new one", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const account = recordId(p, w.keys, "AssetAccount", w.id.cash);
		const old = (await w.pulled()).filter((r) => r.id === account);
		await made(a, w, "Taxi");
		await a.sync();
		const phone = w.phone();
		phone.faults.changes = giving(w, (all) =>
			all.flatMap((r) => (r.id === account ? old : [r])),
		);
		await phone.restart();
		await phone.sync();
		expect(await kinds(phone)).toEqual(["withheld"]);
	});

	it("no false alarm when phones take turns, or after a restore", async () => {
		const w = await newWorld();
		const phones = await w.phones(2);
		const backup = await w.pulled();
		for (let n = 0; n < 6; n++) {
			const [writer, reader] = n % 2 ? phones : [phones[1], phones[0]];
			const id = await made(writer, w, `Taxi ${n}`);
			if (n > 2) ok(await writer.do("expenses.delete", { params: { id } }));
			ok(
				await reader.do("categories.update", {
					id: w.id.red,
					name: `Red ${n}`,
				}),
			);
			for (const phone of [writer, reader, writer, reader]) {
				await phone.sync();
				expect((await kinds(phone)).filter((k) => k !== "overwritten")).toEqual(
					[],
				);
			}
		}
		await w.restore(backup);
		const [a, b] = phones;
		await a.sync();
		expect(new Set(await kinds(a))).toEqual(new Set(["set_aside"]));
		for (const { id } of await a.issues()) ok(await a.retry(id));
		await a.sync();
		expect(await a.sync()).toMatchObject({ status: "ok", issues: 0 });
		// The other phone holds newer versions than the ones sent again.
		await b.sync();
		expect((await kinds(b)).filter((k) => k !== "overwritten")).toEqual([]);
		expect(await (await w.fresh()).issues()).toEqual([]);
	});

	it("no false alarm when the head of a restored server is damaged and has the number of the one this phone remembers (seed 9000035)", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const head = headId(p, w.keys);
		const versionOf = async () =>
			(await w.pulled()).find(({ id }) => id === head)?.version;
		const backup = await w.pulled();
		ok(await a.do("categories.update", { id: w.id.red, name: "Rojo" }));
		await a.sync();
		const remembered = await versionOf();
		await w.restore(backup);
		await made(b, w, "Tea");
		await b.sync();
		expect(await versionOf()).toBe(remembered);
		await w.backend.damage(head);
		await a.sync();
		// Nor is the row called older: nothing proves which vault this is.
		expect(await kinds(a)).toEqual(["altered"]);
		// The person lets the head be written again.
		await a.discard(head);
		a.faults.writes = async () => {
			throw new Error("offline");
		};
		for (let n = 0; n < 2; n++) {
			expect(await a.sync()).toMatchObject({ status: "offline" });
			expect(await a.issues()).toEqual([]);
		}
		a.faults.writes = undefined;
		// Under that one it goes over to the server's rows, and lists its own.
		expect(await a.sync()).toMatchObject({ status: "ok", issues: 1 });
		expect(await a.issues()).toMatchObject([
			{ kind: "set_aside", rows: [{ change: "edited", columns: ["name"] }] },
		]);
		expect(await b.sync()).toMatchObject({ status: "ok", issues: 0 });
		expect(await a.sync()).toMatchObject({ status: "ok", issues: 1 });
		expect(await a.rows()).toEqual(await b.rows());
	});

	it("a server restored in the middle of a first pull is not said to have forked records nobody was shown (seed 9701499)", async () => {
		// Noticed at the first call after it, or between two pages of one pull.
		for (const isBetween of [false, true]) {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			// Dinner ends a page, and the head comes after it.
			w.backend.pageSize = 3;
			// The feed may give the head of an upload before its rows.
			const { writes } = w.vault;
			w.vault.writes = (batch) =>
				writes({ writes: [...batch.writes].reverse() });
			const lunch = recordId(p, w.keys, "Expense", w.id.lunch);
			const backup = await w.pulled();
			const edit = async (phone: Phone, title: string) => {
				const { accountId: _, ...rest } = spend(w, title);
				ok(await phone.do("expenses.update", { ...rest, id: w.id.lunch }));
				await phone.sync();
			};
			await edit(b, "Dinner");
			// The phone remembers a higher head than the restored server will have.
			await made(b, w, "Tea");
			await b.sync();
			await a.sync();
			await a.wipeCache();
			const restore = async () => {
				await w.restore(backup);
				// Another version under the same number, on the page after the head's.
				await edit(await w.fresh(), "Brunch");
				w.backend.pageSize = 2;
			};
			// The first pull gets as far as Dinner.
			let isGiven = false;
			let after = 0;
			a.faults.changes = async (q) => {
				if (isGiven && !isBetween) throw new Error("offline");
				if (isGiven && after++ === 0) await restore();
				// And the one from the start, once it was restored, one page far.
				if (after > 2) throw new Error("offline");
				const page = await w.vault.changes(q);
				isGiven ||= page.records.some(({ id }) => id === lunch);
				return page;
			};
			await a.sync();
			if (!isBetween) {
				await restore();
				let pages = 0;
				a.faults.changes = async (q) => {
					if (pages > 0) throw new Error("offline");
					const page = await w.vault.changes(q);
					pages++;
					return page;
				};
				await a.sync();
			}
			a.faults.changes = undefined;
			await a.sync();
			// Only that the server is older than it was, which is for the person.
			expect(await kinds(a), String(isBetween)).toEqual(["older"]);
			await a.discard(headId(p, w.keys));
			expect(await a.sync()).toMatchObject({ status: "ok", issues: 0 });
			expect(await a.read("expenses.get", { id: w.id.lunch })).toMatchObject({
				title: "Brunch",
			});
		}
	});

	it("pages of a first pull from before a restore are held against nothing and hide nothing: the second one in a pull, one between two looks, one that leaves a single page", async () => {
		/** Dinner instead of lunch, then tea: of both uploads the feed gives a row after the head. */
		const started = async () => {
			for (;;) {
				const w = await newWorld();
				const [a, b] = await w.phones(2);
				const [head, lunch] = [
					headId(p, w.keys),
					recordId(p, w.keys, "Expense", w.id.lunch),
				];
				// The one in memory goes by the order of the writes.
				const { writes } = w.vault;
				w.vault.writes = (batch) =>
					writes({ writes: [...batch.writes].reverse() });
				const backup = await w.pulled();
				const edit = async (phone: Phone, title: string) => {
					const { accountId: _, ...rest } = spend(w, title);
					ok(await phone.do("expenses.update", { ...rest, id: w.id.lunch }));
					await phone.sync();
				};
				const order = async () => (await w.pulled()).map(({ id }) => id);
				await edit(b, "Dinner");
				const ids = await order();
				// The phone remembers a higher head than the restored server will have.
				await made(b, w, "Tea");
				await b.sync();
				// The real server goes by the ids, which are random: then another world.
				const isFirst = ids.indexOf(head) < ids.indexOf(lunch);
				if (isFirst && (await order()).at(-1) !== head)
					return { w, a, head, lunch, backup, edit };
			}
		};
		for (const how of ["twice", "between looks", "one page"] as const) {
			const { w, a, head, lunch, backup, edit } = await started();
			const red = recordId(p, w.keys, "Category", w.id.red);
			await a.sync();
			await a.wipeCache();
			// Seen for the first time, it has the phone look at the whole vault again.
			if (how === "between looks") await w.backend.damage(red);
			w.backend.pageSize = 1;
			// Each restore has another version of it under the same number.
			const restores = how === "twice" ? ["Brunch", "Supper"] : ["Supper"];
			let isDue = false;
			let isOver = false;
			a.faults.changes = async (q) => {
				if (isOver) throw new Error("offline");
				if (isDue) {
					isDue = false;
					const title = restores.shift() as string;
					await w.restore(backup);
					w.backend.pageSize = 100;
					const other = await w.fresh();
					await edit(other, title);
					if (restores.length > 0) {
						await made(other, w, "Coffee");
						await other.sync();
					}
					if (how !== "one page") w.backend.pageSize = 1;
				}
				const page = await w.vault.changes(q);
				const has = (id: string) => page.records.some((r) => r.id === id);
				const isEnough = {
					twice: has(lunch),
					"between looks": !page.hasMore,
					"one page": has(head),
				};
				if (restores.length > 0) isDue = isEnough[how];
				// The last vault, as far as the head: Supper is on the page after it.
				else isOver = has(head) && page.hasMore;
				return page;
			};
			await a.sync();
			expect([restores, isOver], how).toEqual([[], how !== "one page"]);
			a.faults.changes = undefined;
			await a.sync();
			// Only that the server is older than it was, which is for the person.
			expect(await kinds(a), how).toEqual(["older"]);
			await a.discard(head);
			expect(await a.sync()).toMatchObject({ status: "ok", issues: 0 });
			expect(await a.read("expenses.get", { id: w.id.lunch })).toMatchObject({
				title: "Supper",
			});
		}
	});

	it("a first pull that a restore cut off goes over the vault once more, and no more than that", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		await a.wipeCache();
		w.backend.pageSize = 2;
		const looks: (string | undefined)[] = [];
		a.faults.changes = async (q) => {
			looks.push(q.cursor);
			if (looks.length === 3) await w.restore(await w.pulled());
			return w.vault.changes(q);
		};
		expect(await a.sync()).toMatchObject({ status: "ok", issues: 0 });
		expect(looks.filter((cursor) => cursor === undefined)).toHaveLength(2);
	});

	it("a feed that is behind loses, refuses and accuses nothing, and says it is syncing", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		// Another transaction stays open: nothing written from here is given.
		const release = await w.backend.hold();
		await made(b, w, "Tea");
		await b.sync();
		await made(a, w, "Taxi");
		a.faults.writes = async (batch) => {
			await w.vault.writes(batch);
			throw new Error("the connection dropped");
		};
		expect(await a.sync()).toMatchObject({ status: "syncing", sent: 0 });
		expect(await cash(w, a)).toBe("900");
		expect(await a.issues()).toEqual([]);
		await release();
		a.faults.writes = undefined;
		for (const phone of [a, b, a]) await phone.sync();
		expect(await a.issues()).toEqual([]);
		expect(await cash(w, a)).toBe("800");
		expect(await a.rows()).toEqual(await b.rows());
	});

	it("an upload stored with its answer lost, while the feed is behind, is not taken for refused", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const old = await w.pulled();
		await made(a, w, "Coffee");
		await a.sync();
		await made(a, w, "Taxi");
		const release = await w.backend.hold();
		a.faults.writes = async (batch) => {
			a.faults.writes = undefined;
			await w.vault.writes(batch);
			throw new Error("the connection dropped");
		};
		expect(await a.sync()).toMatchObject({ status: "offline" });
		// Refused now, but it may be in the vault: nobody is told it failed.
		a.faults.refuse = true;
		expect(await a.sync()).toMatchObject({ issues: 0 });
		a.faults.refuse = false;
		// Every retry is a conflict that no pull explains.
		for (let n = 0; n < 3; n++) {
			expect(await a.sync()).toMatchObject({ status: "syncing", sent: 0 });
			await a.restart();
			expect(await cash(w, a)).toBe("800");
		}
		// An older head, from a server that lags behind itself, settles nothing.
		const now = a.faults.changes;
		a.faults.changes = async () => ({
			records: old,
			cursor: "",
			hasMore: false,
		});
		await a.sync();
		a.faults.changes = now;
		expect((await kinds(a)).filter((k) => k === "refused")).toEqual([]);
		await release();
		expect(await a.sync()).toMatchObject({ sent: 1 });
		for (const { id, kind } of await a.issues()) {
			expect(["older", "missing"]).toContain(kind);
			await a.retry(id);
		}
		await a.sync();
		expect(await a.sync()).toMatchObject({ status: "ok", issues: 0 });
		expect(await cash(w, a)).toBe("800");
		expect(await a.actions.keys("batch:")).toEqual([]);
	});

	it("a first pull compares this phone's own upload also with the pages stored before the head came", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const backup = await w.pulled();
		const account = recordId(p, w.keys, "AssetAccount", w.id.cash);
		await made(a, w, "One");
		await a.sync();
		const before = (await w.pulled()).filter((r) => r.id === account);
		await w.restore(backup);
		await a.sync();
		for (const { id } of await a.issues()) await a.discard(id);
		await a.sync();
		ok(
			await a.do("expenses.create", {
				title: "Taxi",
				amount: "50",
				currency: "ARS",
				date: "2026-12-24",
				accountId: w.id.cash,
			}),
		);
		a.faults.writes = async (batch) => {
			a.faults.writes = undefined;
			await w.vault.writes(batch);
			throw new Error("the connection dropped");
		};
		await a.sync();
		// The account is the one from before the restore, and the head comes last.
		const head = headId(p, w.keys);
		const all = (await w.pulled()).flatMap((r) =>
			r.id === account ? before : [r],
		);
		expect(before[0]?.version).toBe(
			(await w.pulled()).find((r) => r.id === account)?.version,
		);
		a.faults.changes = async ({ cursor }) => {
			const { cursor: end } = await w.vault.changes({ cursor });
			return cursor
				? {
						records: all.filter((r) => r.id === head),
						cursor: end,
						hasMore: false,
					}
				: {
						records: all.filter((r) => r.id !== head),
						cursor: end,
						hasMore: true,
					};
		};
		await a.wipeCache();
		await a.sync();
		expect((await a.issues()).find((i) => i.id === account)).toMatchObject({
			kind: "altered",
		});
	});

	it("an upload stored after a restore, with its answer lost, is settled by the head that names it", async () => {
		for (const decide of ["retry", "discard"] as const) {
			const w = await newWorld();
			const [a] = await w.phones(1);
			const backup = await w.pulled();
			const account = recordId(p, w.keys, "AssetAccount", w.id.cash);
			const first: Records[] = [];
			for (const title of ["One", "Two", "Three"]) {
				first.push((await w.pulled()).filter((r) => r.id === account));
				await made(a, w, title);
				await a.sync();
			}
			const [, before] = first;
			await w.restore(backup);
			await a.sync();
			await made(a, w, "Taxi");
			a.faults.writes = async (batch) => {
				a.faults.writes = undefined;
				await w.vault.writes(batch);
				throw new Error("the connection dropped");
			};
			await a.sync();
			expect(await cash(w, a)).toBe("900");
			// The first three are set aside, and this one is made on what is left.
			expect(await kinds(a)).toEqual(["set_aside", "set_aside", "set_aside"]);
			// The same version from before the restore is not what this phone uploaded.
			a.faults.changes = giving(w, (all) =>
				all.flatMap((r) => (r.id === account ? (before ?? []) : [r])),
			);
			expect(await a.sync()).toMatchObject({ sent: 1 });
			// It opens, so it is one the server had: nothing to give up or put back.
			expect((await a.issues()).find((i) => i.id === account)).toMatchObject({
				kind: "altered",
				discarding: "takes_servers",
			});
			if (decide === "discard") {
				await a.discard(account);
				await a.sync();
				expect((await a.issues()).some((i) => i.id === account)).toBe(false);
				continue;
			}
			a.faults.changes = undefined;
			ok(await a.retry(account));
			await a.sync();
			expect(await cash(w, a)).toBe("900");
			expect((await a.issues()).filter((i) => i.kind === "refused")).toEqual(
				[],
			);
			await a.restart();
			expect(await cash(w, a)).toBe("900");
		}
	});

	it("a cleared cache and a feed without the head show no empty account and refuse nothing", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		await made(a, w, "Taxi");
		await a.sync();
		const edit = {
			id: w.id.lunch,
			title: "Dinner",
			amount: "12.5",
			currency: "ARS",
			date: "2026-12-23",
		};
		ok(await a.do("expenses.update", edit));
		const head = headId(p, w.keys);
		a.faults.changes = giving(w, (all) => all.filter((r) => r.id !== head));
		await a.wipeCache();
		for (let n = 0; n < 2; n++) {
			expect(await a.sync()).toMatchObject({
				status: "syncing",
				sent: 0,
				issues: 0,
			});
			expect(await a.do("expenses.get", { id: w.id.lunch })).toMatchObject({
				error: { code: "not_ready" },
			});
			await a.restart();
		}
		a.faults.changes = undefined;
		expect(await a.sync()).toMatchObject({ status: "ok", sent: 1, issues: 0 });
		expect(await cash(w, a)).toBe("900");
	});

	it("an upload the server took and threw away is listed and sent again", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		await made(a, w, "One");
		await a.sync();
		await made(a, w, "Two");
		a.faults.writes = async () => {
			a.faults.writes = undefined;
			return { results: [] };
		};
		await a.sync();
		expect(await kinds(a)).toEqual(["dropped"]);
		expect(await a.sync()).toMatchObject({ status: "ok" });
		await b.sync();
		expect(await cash(w, b)).toBe("800");
		expect(await b.rows()).toEqual(await a.rows());
		for (const { id } of await a.issues()) await a.discard(id);
		expect(await a.issues()).toEqual([]);
	});
}
