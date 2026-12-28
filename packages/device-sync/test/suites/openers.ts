/** The app and a background task with the same stores open, and what stays in them. */
import { expect, it } from "vitest";
import { KEEP_SENT_MS } from "../../src/action-log";
import { LEASE_MS } from "../../src/lease";
import { type NewWorld, ok, type Phone, type World } from "../world";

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

export function openersSuite(newWorld: NewWorld) {
	it("two openers that write at once keep both actions, and one key books once", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const task = await a.second();
		const [taxi, tea, pie] = [
			spend(w, "Taxi", "100"),
			spend(w, "Tea", "50"),
			spend(w, "Pie", "7"),
		];
		const answers = await Promise.all([
			a.store.write(taxi),
			task.write(tea),
			a.store.write(pie),
			task.write(pie),
		]);
		answers.forEach(ok);
		expect(answers[3]).toEqual(answers[2]);
		expect(await a.kept()).toHaveLength(3);
		expect(await cash(w, a)).toBe("843");
		await a.restart();
		expect(await a.sync()).toMatchObject({ status: "ok", sent: 3 });
		expect(await cash(w, await w.fresh())).toBe("843");
	});

	it("a loss that the task let go of is listed again when it comes again, and the app goes on (seed 13400012)", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const backup = await w.pulled();
		ok(await a.store.write(spend(w, "Taxi", "100")));
		await a.sync();
		const whole = await w.pulled();
		await w.restore(backup);
		expect(await a.sync()).toMatchObject({ status: "ok", issues: 1 });
		const [first] = await a.issues();
		const task = await a.second();
		expect(await task.discard(`${first?.id}`, "set_aside")).toBe("done");
		await w.restore(whole);
		expect(await a.sync()).toMatchObject({ status: "ok", issues: 0 });
		await w.restore(backup);
		w.wait(60_000);
		expect(await a.sync()).toMatchObject({ status: "ok", issues: 1 });
		// The same loss from the same head has the same name.
		expect((await a.issues()).map((i) => i.id)).toEqual([first?.id]);
		await a.discard(`${first?.id}`);
		expect(await a.issues()).toEqual([]);
	});

	it("an action decided on rows another opener changed meanwhile is decided again", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const task = await a.second();
		const move = (id: string) =>
			w.action("budget.move", {
				id,
				fromEnvelopeId: w.id.food,
				toEnvelopeId: w.id.fun,
				amount: "60",
			});
		// 100 held: only one of the two fits.
		const answers = await Promise.all([
			a.store.write(move("a")),
			task.write(move("b")),
		]);
		expect(answers.filter((o) => o.ok)).toHaveLength(1);
		expect(await a.sync()).toMatchObject({ sent: 1, issues: 0 });
	});

	it("only one opener syncs at a time, and the other knows the outcome after", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const task = await a.second();
		ok(await a.store.write(spend(w, "Taxi", "100")));
		let posts = 0;
		a.faults.writes = async (batch) => {
			posts++;
			expect(await task.sync()).toMatchObject({ status: "syncing", sent: 0 });
			ok(await task.write(spend(w, "Tea", "50")));
			a.faults.writes = undefined;
			return w.vault.writes(batch);
		};
		await a.sync();
		expect(posts).toBe(1);
		expect(await task.sync()).toMatchObject({ status: "ok" });
		expect(await cash(w, a)).toBe("850");
		expect(await a.sync()).toMatchObject({ status: "ok", sent: 0, issues: 0 });
		expect(await cash(w, await w.fresh())).toBe("850");
	});

	it("the app shows what the background task pulled, without a sync of its own", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		expect(await cash(w, a)).toBe("1000");
		ok(await b.store.write(spend(w, "Taxi", "100")));
		await b.sync();
		const task = await a.second();
		await task.sync();
		expect(await cash(w, a)).toBe("900");
	});

	it("an opener that slept through its lease gives way to the one that went on", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const task = await a.second();
		ok(await a.store.write(spend(w, "Taxi", "100")));
		a.faults.writes = async (batch) => {
			a.faults.writes = undefined;
			const answer = await w.vault.writes(batch);
			// Asleep here for longer than the lease; the task settles it and goes on.
			for (let ms = 0; ms <= LEASE_MS; ms += 60_000) w.tick();
			expect(await task.sync()).toMatchObject({ status: "ok", sent: 1 });
			ok(await task.write(spend(w, "Tea", "50")));
			expect(await task.sync()).toMatchObject({ status: "ok", sent: 1 });
			return answer;
		};
		expect(await a.sync()).toMatchObject({ status: "syncing", sent: 0 });
		// It did not put its old rows over the newer ones in the cache.
		expect(await a.rows()).toEqual(await (await w.fresh()).rows());
		expect(await cash(w, a)).toBe("850");
		expect(await a.sync()).toMatchObject({ status: "ok", issues: 0 });
		await b.sync();
		expect(await cash(w, b)).toBe("850");
		expect(await a.rows()).toEqual(await b.rows());
	});

	it("sent actions are dropped after a month, unsent ones never, and an undo copy after a day", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const taxi = spend(w, "Taxi", "100");
		const first = ok(await a.store.write(taxi));
		ok(await a.do("expenses.delete", { params: { id: w.id.lunch } }));
		await a.sync();
		ok(await a.store.write(spend(w, "Tea", "50")));
		expect(await a.actions.keys("undo:")).toHaveLength(1);
		w.wait(23 * 60 * 60 * 1000);
		await a.restart();
		expect(await a.actions.keys("undo:")).toHaveLength(1);
		w.wait(2 * 60 * 60 * 1000);
		await a.restart();
		expect(await a.actions.keys("undo:")).toEqual([]);
		expect(ok(await a.store.write(taxi))).toEqual(first);
		expect(await a.kept()).toHaveLength(3);
		w.wait(KEEP_SENT_MS);
		await a.restart();
		expect(await a.kept()).toHaveLength(1);
		expect(await a.sync()).toMatchObject({ sent: 1 });
	});

	it("the rates are the server's in whole: a new one joins, one it dropped goes", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		expect(await a.read("test.rates")).toEqual(["1000"]);
		w.rate("1100");
		await a.sync();
		expect(await a.read("test.rates")).toEqual(["1000", "1100"]);
		w.rates.shift();
		await a.sync();
		expect(await a.read("test.rates")).toEqual(["1100"]);
	});

	/** The next write of rows into the cache falls asleep, and `meanwhile` happens. */
	const sleepsInCache = (
		w: World,
		phone: Phone,
		meanwhile: () => Promise<unknown>,
	) => {
		const cache = phone.cache();
		const { commit } = cache;
		cache.commit = async (entries, turn) => {
			const all = [...entries];
			if (all.some(([key]) => key.startsWith("record:"))) {
				cache.commit = commit;
				w.wait(LEASE_MS * 2);
				await meanwhile();
			}
			return commit(all, turn);
		};
	};

	it("an opener that sleeps in a cache write does not bring back a choice the task has discarded", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		ok(await b.store.write(spend(w, "Taxi", "100")));
		await b.sync();
		// It is storing the taxi when it falls asleep.
		sleepsInCache(w, a, async () => {
			const task = await a.second();
			await task.sync();
			await w.restore(backup);
			await task.sync();
			const choices = await task.issues();
			expect(choices).toMatchObject([{ kind: "set_aside" }]);
			for (const { id, kind } of choices) await task.discard(id, kind);
			await task.sync();
		});
		await a.sync();
		expect(await a.issues()).toEqual([]);
		expect(await cash(w, a)).toBe("1000");
		expect(await a.sync()).toMatchObject({ status: "ok", issues: 0 });
		expect(await a.rows()).toEqual(await (await w.fresh()).rows());
	});

	it("an opener that sleeps in a cache write does not show the rows of a period the task has left", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		ok(await b.store.write(spend(w, "Taxi", "100")));
		await b.sync();
		await a.sync();
		const receipt = await b.store.period.receiptFor();
		ok(await b.do("categories.update", { id: w.id.red, name: "Rojo" }));
		await b.sync();
		const late = await b.store.period.receiptFor();
		expect(receipt).not.toBeNull();
		sleepsInCache(w, a, async () => {
			await w.restore([]);
			await w.upload();
			const task = await a.second();
			await task.sync();
			expect(await task.period.startOver(late ? [late] : [])).toBe(true);
			await task.sync();
		});
		await a.sync();
		await a.restart();
		await a.sync();
		expect(await a.issues()).toEqual([]);
		expect(await a.rows()).toEqual(await (await w.fresh()).rows());
	});

	it("an opener that sleeps in a cache write does not fill the cache again once a sign-out has emptied it", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		ok(await b.store.write(spend(w, "Taxi", "100")));
		await b.sync();
		const cache = a.cache();
		sleepsInCache(w, a, async () => {
			for (const key of await a.actions.keys("")) await a.actions.delete(key);
			const gone = (await cache.entries("")).map(([key]): [string, null] => [
				key,
				null,
			]);
			expect(gone.length).toBeGreaterThan(0);
			await cache.commit(gone, 1_000_000);
		});
		await a.sync();
		expect(await cache.entries("")).toEqual([]);
	});
}
