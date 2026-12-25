/** Two phones on one account: what each did is kept, in one order both agree on. */
import { expect, it } from "vitest";
import type { PrismaClient } from "~prisma";
import { fakeHandlers } from "../fake-handlers";
import { type NewWorld, ok, type Phone, type World } from "../world";

const lunch = (w: World, over: object) => ({
	id: w.id.lunch,
	title: "Lunch",
	amount: "12.50",
	currency: "ARS",
	date: "2026-12-23",
	excludeFromAnalytics: false,
	...over,
});
const row = async (phone: Phone, id: string) =>
	Object.values(await phone.rows()).find((r) => r.row.id === id)?.row;
/** Every phone hears of everything, and all hold what the vault holds. */
async function agree(w: World, ...phones: Phone[]) {
	for (const phone of [...phones, ...phones]) await phone.sync();
	const vault = await (await w.fresh()).rows();
	for (const phone of phones) expect(await phone.rows()).toEqual(vault);
}
const spend = (w: World, amount: string) => ({
	title: "Taxi",
	amount,
	currency: "ARS",
	date: "2026-12-24",
	accountId: w.id.cash,
});
const move = (w: World, id: string, amount: string) => ({
	id,
	fromEnvelopeId: w.id.food,
	toEnvelopeId: w.id.fun,
	amount,
});

/** As the real save: a rate nobody named is kept, or chosen where there is none. */
function fillsRates(phone: Phone) {
	phone.faults.run = async (db, call) => {
		const { id, rateType } = call.input as Record<string, string>;
		const { expense } = db.client as PrismaClient;
		const before = await expense.findUnique({ where: { id: id ?? "" } });
		const done = await fakeHandlers.run(db, call);
		if (done.ok && call.route.join(".") === "expenses.update")
			await expense.update({
				where: { id },
				data: { rateType: rateType ?? before?.rateType ?? "blue" },
			});
		return done;
	};
}

export function replaySuite(newWorld: NewWorld) {
	it("two phones editing different fields of one row keep both edits", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const { updatedAt } = (await row(a, w.id.lunch)) ?? {};
		const { version: expectedVersion } = (await row(a, w.id.red)) ?? {};
		// Each sends the whole expense and the stamp it read, as the form does.
		const stamp = { expectedUpdatedAt: updatedAt };
		ok(await a.do("expenses.update", lunch(w, { ...stamp, title: "Dinner" })));
		ok(await b.do("expenses.update", lunch(w, { ...stamp, amount: "99" })));
		ok(await b.do("categories.update", { id: w.id.red, name: "Food" }));
		ok(
			await a.do("categories.update", {
				id: w.id.red,
				color: "blue",
				expectedVersion,
			}),
		);
		await agree(w, a, b);
		expect(await row(a, w.id.lunch)).toMatchObject({
			title: "Dinner",
			amount: "99",
		});
		expect(await row(a, w.id.red)).toMatchObject({
			name: "Food",
			color: "blue",
		});
		expect([...(await a.issues()), ...(await b.issues())]).toEqual([]);
	});

	it("two phones editing the same field keep the later one and list it, whichever syncs first", async () => {
		for (const laterSyncsFirst of [false, true]) {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			ok(await a.do("expenses.update", lunch(w, { title: "Early" })));
			ok(
				await b.do(
					"expenses.update",
					lunch(w, { title: "Late", location: "Bar" }),
				),
			);
			const [first, second] = laterSyncsFirst ? [b, a] : [a, b];
			await first.sync();
			await second.sync();
			await agree(w, a, b);
			expect(await row(a, w.id.lunch)).toMatchObject({
				title: "Late",
				location: "Bar",
			});
			expect(await first.issues()).toEqual([]);
			const [issue, ...rest] = await second.issues();
			expect(rest).toEqual([]);
			const [mine, theirs] = laterSyncsFirst
				? ["Early", "Late"]
				: ["Late", "Early"];
			expect(issue).toMatchObject({
				kind: "overwritten",
				clashes: [
					{
						kept: laterSyncsFirst ? "theirs" : "mine",
						mine: { title: mine },
						theirs: { title: theirs },
					},
				],
			});
			await second.discard(issue?.id as string);
			expect(await second.issues()).toEqual([]);
		}
	});

	it("a title and an amount changed on two phones clash in nothing, though the first save filled in the rate type", async () => {
		for (const isTitleFirst of [true, false]) {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			for (const phone of [a, b]) fillsRates(phone);
			ok(await a.do("expenses.update", lunch(w, { title: "Dinner" })));
			ok(await b.do("expenses.update", lunch(w, { amount: "99" })));
			for (const phone of isTitleFirst ? [a, b] : [b, a]) await phone.sync();
			await agree(w, a, b);
			expect(await row(a, w.id.lunch)).toMatchObject({
				title: "Dinner",
				amount: "99",
				rateType: "blue",
			});
			expect([...(await a.issues()), ...(await b.issues())]).toEqual([]);
			// Two amounts are a clash all the same.
			ok(await a.do("expenses.update", lunch(w, { amount: "5" })));
			ok(await b.do("expenses.update", lunch(w, { amount: "6" })));
			await a.sync();
			await b.sync();
			expect(await b.issues()).toMatchObject([
				{ kind: "overwritten", clashes: [{ mine: { amount: "6" } }] },
			]);
		}
	});

	it("a rate named on one phone is not lost without a word to the rate the other phone filled in and saw", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		for (const phone of [a, b]) fillsRates(phone);
		ok(await b.do("expenses.update", lunch(w, { rateType: "official" })));
		ok(await a.do("expenses.update", lunch(w, { title: "Dinner" })));
		await a.sync();
		// The form sends the rate it shows, which the save before filled in.
		const edit = { title: "Dinner", amount: "25", rateType: "blue" };
		ok(await a.do("expenses.update", lunch(w, edit)));
		await b.sync();
		await a.sync();
		await agree(w, a, b);
		expect(await a.issues()).toMatchObject([
			{
				kind: "overwritten",
				clashes: [
					{ mine: { rateType: "blue" }, theirs: { rateType: "official" } },
				],
			},
		]);
	});

	it("the later change of each field stays, also when the other one of the row is newer", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		ok(await b.do("expenses.update", lunch(w, { title: "Early" })));
		ok(await a.do("expenses.update", lunch(w, { title: "Late" })));
		// The row's own stamp is now newer than the title of the other phone.
		ok(
			await b.do("expenses.update", lunch(w, { title: "Early", amount: "99" })),
		);
		await b.sync();
		await agree(w, a, b);
		expect(await row(a, w.id.lunch)).toMatchObject({
			title: "Late",
			amount: "99",
		});
		expect(await a.issues()).toMatchObject([
			{ kind: "overwritten", clashes: [{ kept: "mine" }] },
		]);
	});

	it("an older delete does not destroy a newer edit, and a newer one says what it took", async () => {
		for (const editIsNewer of [true, false]) {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			const remove = () =>
				a.do("expenses.delete", { params: { id: w.id.lunch } });
			const edit = () => b.do("expenses.update", lunch(w, { title: "Dinner" }));
			for (const act of editIsNewer ? [remove, edit] : [edit, remove])
				ok(await act());
			await b.sync();
			await agree(w, a, b);
			const issues = await a.issues();
			expect(issues).toHaveLength(1);
			if (editIsNewer) {
				expect(await row(a, w.id.lunch)).toMatchObject({ title: "Dinner" });
				expect(issues[0]).toMatchObject({
					kind: "refused",
					error: { code: "changed_since" },
					action: { route: ["expenses", "delete"] },
				});
			} else {
				expect(await row(a, w.id.lunch)).toBeUndefined();
				expect(issues[0]).toMatchObject({
					kind: "overwritten",
					clashes: [
						{
							kept: "mine",
							mine: { deleted: true },
							theirs: { title: "Dinner" },
						},
					],
				});
			}
			expect(await b.issues()).toEqual([]);
		}
	});

	it("a sent expense can be undone after another phone spent from the same account", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const made = ok<{ undo: string }>(
			await a.do("expenses.create", spend(w, "100")),
		);
		await a.sync();
		ok(await a.do("expenses.undo", { token: made.undo }));
		ok(await b.do("expenses.create", spend(w, "7")));
		await b.sync();
		await agree(w, a, b);
		expect(await a.issues()).toEqual([]);
		expect(await a.read("accounts.balance", { id: w.id.cash })).toBe("993");
	});

	it("an edit of a deleted row is listed with its input, and can be dropped", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		ok(await a.do("expenses.delete", { params: { id: w.id.lunch } }));
		await a.sync();
		const input = lunch(w, { title: "Dinner" });
		ok(await b.do("expenses.update", input));
		expect(await b.sync()).toMatchObject({ status: "ok", sent: 0, issues: 1 });
		const [issue] = await b.issues();
		expect(issue).toMatchObject({
			kind: "refused",
			error: { code: "not_found" },
			action: { input },
		});
		await b.restart();
		expect(await b.issues()).toEqual([issue]);
		expect(await b.retry(issue?.id as string)).toMatchObject({
			ok: false,
		});
		expect(await b.issues()).toHaveLength(1);
		await b.discard(issue?.id as string);
		expect(await b.issues()).toEqual([]);
		await agree(w, a, b);
		expect(await row(b, w.id.lunch)).toBeUndefined();
	});

	it("two phones moving money on one account end with the right balance", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const balances = (phone: Phone) =>
			Promise.all(
				[w.id.cash, w.id.bank].map((id) =>
					phone.read("accounts.balance", { id }),
				),
			);
		const transfer = { from: w.id.cash, to: w.id.bank };
		ok(await a.do("expenses.create", spend(w, "100")));
		ok(await b.do("transfers.create", { ...transfer, amount: "300.25" }));
		await a.sync();
		await b.sync();
		ok(await a.do("transfers.create", { ...transfer, amount: "0.75" }));
		ok(await b.do("expenses.create", spend(w, "9")));
		await agree(w, a, b);
		// 1000 - 100 - 300.25 - 0.75 - 9, and 1000 + 301.
		expect(await balances(a)).toEqual(["590", "1301"]);
		expect(await balances(b)).toEqual(["590", "1301"]);
	});

	it("two phones moving budget money cannot break an envelope's cap", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		ok(await a.do("budget.move", move(w, "a1", "70")));
		ok(await b.do("budget.move", move(w, "b1", "60")));
		ok(await b.do("budget.move", move(w, "b2", "30")));
		await a.sync();
		expect(await b.sync()).toMatchObject({ sent: 1, issues: 1 });
		await agree(w, a, b);
		// 100 held: 70 and 30 fit, 60 does not.
		expect(await a.read("budget.held", { id: w.id.food })).toBe(0);
		expect(await b.read("budget.held", { id: w.id.fun })).toBe(100);
		expect(await b.issues()).toMatchObject([
			{ error: { code: "not_enough_left" }, action: { input: { id: "b1" } } },
		]);
	});

	it("a due item both phones post is posted once, and the second job says nothing", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const job = { templateId: w.id.rent, due: "2026-12-24" };
		for (const phone of [a, b])
			expect(
				ok(await phone.do("recurring.post", job, { job: "post" })),
			).toEqual({
				posted: true,
			});
		await a.sync();
		expect(await b.sync()).toMatchObject({ status: "ok", issues: 0 });
		await agree(w, a, b);
		const rent = Object.values(await b.rows()).filter(
			(r) => r.table === "Expense" && r.row.title === "Rent",
		);
		expect(rent).toHaveLength(1);
		expect(await b.actions.keys("issue:")).toEqual([]);
		// A job with nothing to do is not even kept.
		const before = await b.kept();
		ok(await b.do("recurring.post", job, { job: "post" }));
		expect(await b.kept()).toEqual(before);
	});

	const undoOf = (value: { undo?: string; redo?: string }) => ({
		token: value.undo ?? value.redo,
	});

	it("P50: undo works after a sync and after a restart, and redo and one before a sync too", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const cash = () => a.read("accounts.balance", { id: w.id.cash });
		const undo = async (from: object) =>
			ok<object>(await a.do("expenses.undo", undoOf(from)));
		const settled = [
			async () => {},
			() => a.sync(),
			async () => {
				await a.sync();
				await a.restart();
			},
		];
		for (const [n, then] of settled.entries()) {
			const made = ok<{ expense: { id: string }; undo: string }>(
				await a.do("expenses.create", {
					...spend(w, "100"),
					title: `Taxi ${n}`,
				}),
			);
			await then();
			expect(await cash()).toBe("900");
			const undone = await undo(made);
			await then();
			expect(await cash()).toBe("1000");
			const redone = await undo(undone);
			await then();
			expect(await cash()).toBe("900");
			// A delete takes the row and its leg; the undo copy brings both back.
			const gone = ok<object>(
				await a.do("expenses.delete", { params: { id: made.expense.id } }),
			);
			await then();
			expect(await cash()).toBe("1000");
			const back = await undo(gone);
			await then();
			expect(await cash()).toBe("900");
			expect(redone).toBeDefined();
			await undo(back);
			await then();
		}
		await agree(w, a, b);
		expect(await a.issues()).toEqual([]);
		expect(await cash()).toBe("1000");
	});

	it("an undone action the server never saw sends no row", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const made = ok<{ undo: string }>(
			await a.do("expenses.create", spend(w, "100")),
		);
		ok(await a.do("expenses.undo", undoOf(made)));
		a.faults.writes = async ({ writes }) => {
			// The account row went there and back; the expense never leaves.
			expect(writes.length).toBeLessThanOrEqual(2);
			return w.vault.writes({ writes });
		};
		expect(await a.sync()).toMatchObject({ status: "ok", issues: 0 });
		expect(Object.keys(await (await w.fresh()).rows())).toHaveLength(
			w.rows.length,
		);
	});

	it("an undo made before its action ran again puts back the newer rows, not the old ones", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const made = ok<{ undo: string }>(
			await a.do("expenses.update", lunch(w, { title: "Dinner" })),
		);
		ok(await a.do("expenses.undo", undoOf(made)));
		ok(await b.do("expenses.update", lunch(w, { amount: "99" })));
		await b.sync();
		await agree(w, a, b);
		expect(await row(b, w.id.lunch)).toMatchObject({
			title: "Lunch",
			amount: "99",
		});
		expect(await a.issues()).toEqual([]);
	});

	it("an undo of a sent edit is refused and listed when another phone changed the row since", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const made = ok<{ undo: string }>(
			await a.do("expenses.update", lunch(w, { title: "Dinner" })),
		);
		await a.sync();
		await b.sync();
		ok(await a.do("expenses.undo", undoOf(made)));
		ok(
			await b.do(
				"expenses.update",
				lunch(w, { title: "Dinner", amount: "99" }),
			),
		);
		await b.sync();
		await agree(w, a, b);
		expect(await row(a, w.id.lunch)).toMatchObject({
			title: "Dinner",
			amount: "99",
		});
		expect(await a.issues()).toMatchObject([
			{ kind: "refused", error: { code: "changed_since" } },
		]);
	});

	it("the undo of an action the newer rows refused touches nothing", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const same = {
			...spend(w, "100"),
			id: w.id.lunch.replace(/^.{8}/, "00000000"),
		};
		const made = ok<{ undo: string }>(await a.do("expenses.create", same));
		ok(await a.do("expenses.undo", undoOf(made)));
		// The other phone got a row in under that id first.
		ok(await b.do("expenses.create", same));
		await b.sync();
		await agree(w, a, b);
		expect(await row(a, same.id)).toMatchObject({ title: "Taxi" });
		expect(await a.issues()).toEqual([]);
	});

	it("an action the newer rows refuse goes without a word when it was undone", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const made = ok<{ undo: string }>(
			await a.do("expenses.update", lunch(w, { title: "Dinner" })),
		);
		ok(await a.do("expenses.undo", undoOf(made)));
		ok(await b.do("expenses.delete", { params: { id: w.id.lunch } }));
		await b.sync();
		await agree(w, a, b);
		expect(await a.issues()).toEqual([]);
	});

	it("an undo made offline still works when it is sent more than a day later", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const taxi = ok<{ expense: { id: string } }>(
			await a.do("expenses.create", spend(w, "100")),
		).expense.id;
		await a.sync();
		const gone = ok<{ undo: string }>(
			await a.do("expenses.delete", { params: { id: taxi } }),
		);
		await a.sync();
		ok(await a.do("expenses.undo", { token: gone.undo }));
		const cash = () => a.read("accounts.balance", { id: w.id.cash });
		expect(await cash()).toBe("900");
		w.wait(26 * 3_600_000);
		await a.restart();
		expect(await cash()).toBe("900");
		expect(await a.sync()).toMatchObject({ sent: 1, issues: 0 });
		await agree(w, a, b);
		expect(await row(b, taxi)).toBeDefined();
		// Sent, its copy goes.
		await a.restart();
		expect(await a.actions.keys("undo:")).toEqual([]);
	});

	it("a refused action the person let go of answers its key and does not run again", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const action = w.action("budget.move", move(w, "m1", "80"));
		ok(await a.store.write(action));
		ok(await b.do("budget.move", move(w, "m2", "80")));
		await b.sync();
		await a.sync();
		const [issue] = await a.issues();
		expect(issue).toMatchObject({ kind: "refused" });
		await a.discard(action.key);
		ok(
			await b.do("budget.move", {
				id: "m3",
				fromEnvelopeId: w.id.fun,
				toEnvelopeId: w.id.food,
				amount: "80",
			}),
		);
		await b.sync();
		await a.sync();
		expect(await a.store.write(action)).toMatchObject({
			error: { code: "not_enough_left" },
		});
		expect(await a.kept()).toEqual([]);
	});

	it("a delete that was undone does not let an older edit of another phone win", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		ok(await b.do("expenses.update", lunch(w, { title: "Brunch" })));
		ok(await a.do("expenses.update", lunch(w, { title: "Dinner" })));
		const gone = ok<{ undo: string }>(
			await a.do("expenses.delete", { params: { id: w.id.lunch } }),
		);
		ok(await a.do("expenses.undo", { token: gone.undo }));
		await a.sync();
		await b.sync();
		await agree(w, a, b);
		expect((await row(b, w.id.lunch))?.title).toBe("Dinner");
	});
}
