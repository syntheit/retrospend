import type { RetrospendClient } from "@retrospend/api-client";
import { memoryStore } from "@retrospend/device-sync";
import type { Aside, Entry } from "@retrospend/device-sync/action-log";
import { describe, expect, it } from "vitest";
import { openSendOn } from "./send-on";

// A choice that is kept while protection is off, over a server in memory that
// answers a key again as the real one does. Over the real routes, with the
// figures: src/test/device-server/keep-off.pg.test.ts. What may be kept at all:
// device-sync/test/plain-expense.test.ts.

type Row = Record<string, unknown>;
interface Call {
	name: string;
	key?: string;
	input: Row;
}
const refusal = (status: number, code: string) =>
	Object.assign(new Error(code), { status, code });
const LOST = () => new TypeError("Network request failed");
/** The stored amount of a row; its answer has the rounded one. */
const exactOf = ({ exact, amount }: Row) =>
	exact ?? String((amount as { minor: number }).minor / 100);

/** An account in Buenos Aires, whose expenses are these. */
function server(rows: Row[] = []) {
	const calls: Call[] = [];
	/** What each key came to, and of which body. A refusal frees it. */
	const kept = new Map<string, { of: string; answer: unknown }>();
	let clock = 0;
	const self = {
		calls,
		zone: "America/Argentina/Buenos_Aires" as string | null,
		home: "ARS",
		/** A day later: no key is known any more. */
		forgetKeys: () => kept.clear(),
		/** Runs before a call is done, and once it is: what it throws is what the phone hears. */
		before: (_call: Call) => {},
		after: (_call: Call) => {},
		row: (id: string) => rows.find((r) => r.id === id),
		remove(id: string) {
			rows.splice(
				rows.findIndex((r) => r.id === id),
				1,
			);
		},
		write(row: Row) {
			const now = {
				kind: "expense",
				amortizeOver: null,
				categoryId: null,
				location: null,
				description: null,
				excludeFromAnalytics: false,
				...row,
				updatedAt: `2026-12-29T10:00:0${++clock}.000Z`,
			};
			if (self.row(String(row.id))) self.remove(String(row.id));
			rows.push(now);
			return now;
		},
		writes: () => calls.filter(({ key }) => key !== undefined),
	};
	const dto = ({ expectedUpdatedAt: _, amount, currency, ...input }: Row) => ({
		...input,
		amount: { minor: Math.round(Number(amount) * 100), currency },
	});
	const routes: Record<string, (input: Row) => unknown> = {
		"settings.get": () => ({ homeCurrency: self.home, timeZone: self.zone }),
		"expenses.get": ({ id }) => {
			const row = self.row(String(id));
			if (!row) throw refusal(404, "not_found");
			return row;
		},
		// The newest of them, as the server does.
		"expenses.duplicates": ({ amount }) => {
			const alike = rows.filter((r) => exactOf(r) === amount);
			const expenseId =
				alike
					.map((r) => String(r.id))
					.sort()
					.at(-1) ?? null;
			return { duplicate: expenseId !== null, expenseId };
		},
		"expenses.previewCreate": () => ({ changes: ["new"] }),
		"expenses.previewUpdate": () => ({ changes: ["edit"] }),
		"expenses.create": (input) => {
			if (self.row(String(input.id))) throw refusal(409, "id_taken");
			return { expense: self.write(dto(input)), undo: "made" };
		},
		"expenses.update": (input) => {
			const row = self.row(String(input.id));
			if (!row) throw refusal(404, "not_found");
			if (row.updatedAt !== input.expectedUpdatedAt)
				throw refusal(409, "expense_changed");
			return { expense: self.write({ ...row, ...dto(input) }), undo: "edited" };
		},
		"expenses.undo": () => ({ id: "e1", redo: "again" }),
	};
	const run = (call: Call) => {
		const { name, key, input } = call;
		const of = JSON.stringify([name, input]);
		const before = key === undefined ? undefined : kept.get(key);
		if (before && before.of !== of)
			throw refusal(409, "idempotency_key_reused");
		const answer = before?.answer ?? routes[name]?.(input);
		if (key !== undefined) kept.set(key, { of, answer });
		return answer;
	};
	const api = new Proxy(
		{},
		{
			get: (_, group: string) =>
				new Proxy(
					{},
					{
						get:
							(_g, route: string) =>
							async (
								input: Row,
								options: { context?: { idempotencyKey?: string } } = {},
							) => {
								const key = options.context?.idempotencyKey;
								const call = {
									name: `${group}.${route}`,
									input,
									...(key && { key }),
								};
								calls.push(call);
								self.before(call);
								const answer = run(call);
								self.after(call);
								return answer;
							},
					},
				),
		},
	) as RetrospendClient;
	return Object.assign(self, { api });
}
type Server = ReturnType<typeof server>;

const MINE: Row = {
	...{ id: "e1", userId: "u1", title: "Taxi", amount: "50", currency: "USD" },
	...{ date: "2026-12-02T03:00:00.000Z", categoryId: null },
	...{ amountInUSD: "50", exchangeRate: "1", pricingSource: "MANUAL" },
	...{ location: null, description: null, status: "FINALIZED" },
	createdAt: "2026-12-02T15:00:00.000Z",
	updatedAt: "2026-12-02T16:00:00.000Z",
	...{ isAmortizedParent: false, isAmortizedChild: false, parentId: null },
	...{ recurringTemplateId: null, excludeFromAnalytics: false },
	...{ direction: "OUT", entryKind: "STANDARD", inType: null },
	...{ amortizeMode: "INSTALLMENTS", keepInWealth: false },
	...{ budgetEnvelopeId: null, movedInAt: null, planBatchId: null },
	...{ rateType: "blue", homeCurrency: "ARS", homeRate: "1400" },
	...{ homeAmount: "70000", importFingerprint: null },
};
const WAS = { ...MINE, updatedAt: "2026-12-01T10:00:00.000Z" };
const choice = (row: Row = {}, id = "a1"): Aside =>
	({
		id,
		at: "2026-12-29T10:00:00.000Z",
		ended: true,
		parents: [],
		rows: [
			{
				...{ record: "Expense:e1", table: "Expense", rowId: "e1" },
				...{ change: "added", mine: MINE, was: null, madeAt: [""] },
				...row,
			},
		],
	}) as unknown as Aside;
const edit = (to: Row, was: Row = {}) =>
	choice({
		change: "edited",
		mine: { ...MINE, ...was, ...to },
		was: { ...WAS, ...was },
		columns: Object.keys(to),
	});
/** The server's row as it was when the loss was found. */
const asWas = (over: Row = {}) => ({
	...{ id: "e1", kind: "expense", title: "Taxi", rateType: "blue" },
	...{ amount: { minor: 5000, currency: "USD" }, date: "2026-12-02" },
	...{ categoryId: null, location: null, description: null },
	...{ amortizeOver: null, excludeFromAnalytics: false },
	updatedAt: WAS.updatedAt,
	...over,
});

/** A change that waits for the choice, as send-on.ts lists it. */
function held(n: number, route: string, input: Row, more: Partial<Entry> = {}) {
	const action = {
		...{ key: `k${n}`, route: route.split("."), input },
		...{ at: "", seed: "" },
	};
	const entry = {
		...{ n, action, zone: "UTC", outcome: { ok: true, value: null } },
		...more,
	};
	return [
		`issue:k${n}`,
		{
			...{ id: `k${n}`, kind: "refused", action, entry },
			error: { code: "held", status: 424 },
		},
	] as const;
}

async function phone(
	to: Server,
	listed: readonly Aside[],
	more: readonly (readonly [string, unknown])[] = [],
) {
	const actions = memoryStore();
	for (const aside of listed)
		await actions.set(`aside:${aside.id}`, JSON.stringify(aside));
	for (const [key, value] of more)
		await actions.set(key, JSON.stringify(value));
	let names = 0;
	const self = {
		actions,
		/** What the server says of the account when it is asked. */
		isOff: true,
		/** The app after a start: it knows what is stored. */
		open: () =>
			openSendOn({
				api: to.api,
				async ordinary() {
					if (!self.isOff) throw refusal(403, "protected_account");
					return to.api;
				},
				timed: (run) => run({}),
				actions,
				now: () => 1_800_000_000_000,
				newName: () => `new${++names}`,
				onProgress: () => {},
			}),
		keep: async (id = "a1") => (await self.open()).retry(id, "set_aside"),
		look: async (id = "a1") => (await self.open()).preview(id),
		undo: async (outcome: unknown) =>
			(await self.open()).undoKeep(
				(outcome as { value: { undo: string } }).value.undo,
			),
		listed: async () => (await self.open()).issues().map(({ id }) => id),
	};
	return self;
}
const refusedAs = (code: string) => ({ ok: false, error: { code } });

describe("what the list says of a choice", () => {
	it("a plain expense can be kept, anything else is a file", async () => {
		const two = choice();
		const both = { ...two, id: "a2", rows: [...two.rows, ...two.rows] };
		const p = await phone(server(), [two, both]);
		const says = (await p.open()).issues();
		expect(says[0]).not.toHaveProperty("keeps");
		expect(says[0]).toMatchObject({ ended: true });
		expect(says[1]).toMatchObject({ id: "a2", keeps: "export" });
		expect(await p.keep("a2")).toMatchObject(refusedAs("cannot_keep"));
		expect(await p.look("a2")).toMatchObject(refusedAs("cannot_keep"));
		expect(await p.keep("a3")).toMatchObject(refusedAs("not_listed"));
	});

	it("nothing is kept where nobody can say that the account is not protected", async () => {
		const to = server();
		const p = await phone(to, [choice()]);
		const list = await openSendOn({
			api: to.api,
			timed: (run) => run({}),
			actions: p.actions,
			now: () => 0,
			newName: () => "new",
			onProgress: () => {},
		});
		expect(list.issues()).toMatchObject([{ keeps: "export" }]);
		expect(await list.retry("a1", "set_aside")).toMatchObject({ ok: false });
		expect(await list.preview("a1")).toMatchObject({ ok: false });
		expect(await list.undoKeep("{}")).toMatchObject({ ok: false });
		expect(to.calls).toEqual([]);
	});
});

describe("a lost expense", () => {
	const BODY = {
		...{ id: "e1", title: "Taxi", amount: "50", currency: "USD" },
		...{ date: "2026-12-02", rateType: "blue", excludeFromAnalytics: false },
	};
	it("the look writes nothing; then it is made once, under the key of the choice", async () => {
		const to = server();
		const p = await phone(to, [choice()]);
		expect(await p.look()).toEqual({ ok: true, value: { changes: ["new"] } });
		expect(to.writes()).toEqual([]);
		expect(to.calls.at(-1)).toEqual({
			name: "expenses.previewCreate",
			input: BODY,
		});
		expect(await p.listed()).toEqual(["a1"]);
		expect(await p.keep()).toMatchObject({ ok: true });
		expect(to.writes()).toEqual([
			{ name: "expenses.create", key: "keep:a1", input: BODY },
		]);
		expect(await p.listed()).toEqual([]);
	});

	it("an answer that is lost: it stays listed, and the next try finds it there and sends nothing", async () => {
		const to = server();
		const p = await phone(to, [choice()]);
		to.after = ({ name }) => {
			if (name === "expenses.create") throw LOST();
		};
		await expect(p.keep()).rejects.toThrow("Network");
		expect(await p.listed()).toEqual(["a1"]);
		// Its sheet says that nothing changes, by a dry run of the row as it is.
		expect(await p.look()).toEqual({ ok: true, value: { changes: ["edit"] } });
		expect(await p.keep()).toEqual({ ok: true, value: {} });
		expect(to.writes()).toHaveLength(1);
		expect(await p.listed()).toEqual([]);
	});

	it("the look after it is lost too: the same", async () => {
		const to = server();
		const p = await phone(to, [choice()]);
		to.before = ({ name }) => {
			if (name === "expenses.get" && to.row("e1")) throw LOST();
		};
		await expect(p.keep()).rejects.toThrow("Network");
		expect(await p.listed()).toEqual(["a1"]);
		to.before = () => {};
		expect(await p.keep()).toEqual({ ok: true, value: {} });
		expect(to.writes()).toHaveLength(1);
	});

	it("made while this phone looked away: a taken id is done when the row says the same", async () => {
		const to = server();
		const p = await phone(to, [choice()]);
		to.before = ({ name }) => {
			if (name === "expenses.create" && !to.row("e1")) to.write(asWas());
		};
		expect(await p.keep()).toEqual({ ok: true, value: {} });
		expect(await p.listed()).toEqual([]);
	});

	it("a taken id is not done when the row says something else, or is one nobody here can see", async () => {
		for (const [there, isSeen] of [
			[asWas({ title: "Taxi home" }), true],
			[asWas(), false],
		] as const) {
			const to = server();
			const p = await phone(to, [choice()]);
			to.before = ({ name }) => {
				if (name === "expenses.create" && !to.row("e1")) to.write(there);
				if (name === "expenses.get" && !isSeen) throw refusal(404, "not_found");
			};
			expect(await p.keep()).toMatchObject(refusedAs("changed_since"));
			expect(await p.listed()).toEqual(["a1"]);
			// And with that row there from the start nothing is sent.
			if (!isSeen) continue;
			const sent = to.writes().length;
			expect(await p.keep()).toMatchObject(refusedAs("changed_since"));
			expect(to.writes()).toHaveLength(sent);
		}
	});

	it("kept on another phone, and deleted since: the old answer is not taken for a new expense", async () => {
		const to = server();
		const [a, b] = [await phone(to, [choice()]), await phone(to, [choice()])];
		expect(await a.keep()).toMatchObject({ ok: true });
		to.remove("e1");
		expect(await b.keep()).toMatchObject({ ok: true });
		expect(to.row("e1")).toMatchObject({ title: "Taxi" });
		expect(to.writes().map(({ key }) => key)).toEqual([
			"keep:a1",
			"keep:a1",
			"keep:a1:2",
		]);
	});

	it("a refusal leaves it listed, in the words of the app", async () => {
		for (const [status, code, said] of [
			[404, "not_found", "not_found"],
			[400, "bad_request", "cannot_keep"],
			[400, "validation_failed", "cannot_keep"],
			[422, "missing_rate", "missing_rate"],
		] as const) {
			const to = server();
			const p = await phone(to, [choice()]);
			to.before = ({ name }) => {
				if (/reate/.test(name)) throw refusal(status, code);
			};
			expect(await p.look()).toMatchObject(refusedAs(said));
			expect(await p.keep()).toMatchObject(refusedAs(said));
			expect(await p.listed()).toEqual(["a1"]);
		}
	});

	it("without a time zone nobody can say its day, so nothing is sent", async () => {
		const to = server();
		to.zone = null;
		const p = await phone(to, [choice()]);
		expect(await p.keep()).toMatchObject(refusedAs("cannot_keep"));
		expect(to.writes()).toEqual([]);
	});

	it("a rate without a name, and another home currency since: the server would take its usual one, so nothing is sent", async () => {
		const to = server();
		const booked = { homeCurrency: "USD", homeRate: "1", homeAmount: "50" };
		const mine = { ...MINE, ...booked, rateType: null };
		const p = await phone(to, [choice({ mine })]);
		expect(await p.keep()).toMatchObject(refusedAs("cannot_keep"));
		expect(to.writes()).toEqual([]);
		to.home = "USD";
		expect(await p.keep()).toMatchObject({ ok: true });
	});

	it("protection is on again: nothing of it leaves, and it stays listed", async () => {
		const to = server();
		const p = await phone(to, [choice()]);
		p.isOff = false;
		await expect(p.look()).rejects.toMatchObject({ code: "protected_account" });
		await expect(p.keep()).rejects.toMatchObject({ code: "protected_account" });
		expect(to.calls).toEqual([]);
		// Or it came on between that answer and the write.
		p.isOff = true;
		to.before = ({ key }) => {
			if (key) throw refusal(403, "protected_account");
		};
		await expect(p.keep()).rejects.toMatchObject({ code: "protected_account" });
		expect(await p.listed()).toEqual(["a1"]);
	});
});

describe("a lost edit", () => {
	it("goes over the version of now, and says what somebody changed since", async () => {
		const to = server([asWas()]);
		const now = to.write(asWas({ location: "Boedo", date: "2026-12-05" }));
		const p = await phone(to, [edit({ amount: "80" })]);
		expect(await p.keep()).toMatchObject({ ok: true });
		expect(to.writes()).toEqual([
			{
				name: "expenses.update",
				key: "keep:a1",
				input: {
					...{ id: "e1", title: "Taxi", amount: "80", currency: "USD" },
					...{ date: "2026-12-05", rateType: "blue", location: "Boedo" },
					...{ excludeFromAnalytics: false, expectedUpdatedAt: now.updatedAt },
				},
			},
		]);
		expect(await p.listed()).toEqual([]);
	});

	it("an answer that is lost: found done, also when another field was changed since", async () => {
		const to = server([asWas()]);
		const p = await phone(to, [edit({ title: "Taxi home" })]);
		to.after = ({ key }) => {
			if (key) throw LOST();
		};
		await expect(p.keep()).rejects.toThrow("Network");
		to.write({ ...to.row("e1"), location: "Boedo" });
		expect(await p.keep()).toEqual({ ok: true, value: {} });
		expect(to.writes()).toHaveLength(1);
		expect(to.row("e1")).toMatchObject({
			title: "Taxi home",
			location: "Boedo",
		});
	});

	it("an answer that is lost, and the same field changed since: the newer one stays", async () => {
		const to = server([asWas()]);
		const p = await phone(to, [edit({ title: "Taxi home" })]);
		to.after = ({ key }) => {
			if (key) throw LOST();
		};
		await expect(p.keep()).rejects.toThrow("Network");
		to.after = () => {};
		to.write({ ...to.row("e1"), title: "Bus" });
		expect(await p.keep()).toMatchObject(refusedAs("changed_since"));
		// And also once the server forgot the key.
		to.forgetKeys();
		expect(await p.look()).toMatchObject(refusedAs("changed_since"));
		expect(await p.keep()).toMatchObject(refusedAs("changed_since"));
		expect(to.row("e1")).toMatchObject({ title: "Bus" });
		expect(await p.listed()).toEqual(["a1"]);
	});

	it("never goes over a newer value of the same field: neither a title nor money", async () => {
		for (const [lost, newer] of [
			[{ title: "Taxi home" }, { title: "Cab to the airport" }],
			[{ amount: "80" }, { amount: { minor: 9000, currency: "USD" } }],
			[
				{ title: "Taxi home", amount: "80" },
				{ amount: { minor: 9000, currency: "USD" } },
			],
		] as [Row, Row][]) {
			const to = server([asWas()]);
			to.write({ ...to.row("e1"), ...newer });
			const p = await phone(to, [edit(lost)]);
			expect(await p.look()).toMatchObject(refusedAs("changed_since"));
			expect(await p.keep()).toMatchObject(refusedAs("changed_since"));
			expect(to.writes()).toEqual([]);
			expect(to.row("e1")).toMatchObject(newer);
			expect(await p.listed()).toEqual(["a1"]);
		}
	});

	it("finer than a cent it is not there because it reads the same: it is sent", async () => {
		const amount = { minor: 1012, currency: "USD" };
		for (const updatedAt of [WAS.updatedAt, "later"]) {
			const to = server([asWas({ amount, exact: "10.12", updatedAt })]);
			const p = await phone(to, [
				edit({ amount: "10.125" }, { amount: "10.12" }),
			]);
			expect(await p.keep()).toMatchObject({ ok: true });
			expect(to.writes()).toMatchObject([{ input: { amount: "10.125" } }]);
		}
		// And once the server has it, it is.
		const to = server([asWas({ amount, exact: "10.125", updatedAt: "later" })]);
		const p = await phone(to, [
			edit({ amount: "10.125" }, { amount: "10.12" }),
		]);
		expect(await p.keep()).toEqual({ ok: true, value: {} });
		expect(to.writes()).toEqual([]);
	});

	it("done elsewhere, and spread there since: there is nothing to send, nor to try", async () => {
		const to = server([asWas({ title: "Taxi home", amortizeOver: 3 })]);
		const p = await phone(to, [edit({ title: "Taxi home" })]);
		expect(await p.look()).toEqual({
			ok: true,
			value: { changes: [], unchanged: [], unavailable: [] },
		});
		expect(await p.keep()).toEqual({ ok: true, value: {} });
		expect(to.calls.map(({ name }) => name)).not.toContain(
			"expenses.previewUpdate",
		);
		expect(to.writes()).toEqual([]);
	});

	it("changed between the look and the write: refused, nothing written over it", async () => {
		const to = server([asWas()]);
		const p = await phone(to, [edit({ title: "Taxi home" })]);
		let isLate = true;
		to.before = ({ key }) => {
			if (key && isLate) to.write({ ...to.row("e1"), location: "Boedo" });
			isLate = isLate && !key;
		};
		expect(await p.keep()).toMatchObject(refusedAs("changed_since"));
		expect(to.row("e1")).toMatchObject({ title: "Taxi", location: "Boedo" });
		expect(await p.keep()).toMatchObject({ ok: true });
		expect(to.row("e1")).toMatchObject({
			title: "Taxi home",
			location: "Boedo",
		});
	});

	it.each<[string, Row | null, string]>([
		["is gone", null, "not_found"],
		["is spread by now", { amortizeOver: 3 }, "cannot_keep"],
		["has a typed rate by now", { rateType: "custom" }, "cannot_keep"],
		[
			"is in another currency by now",
			{ amount: { minor: 5000, currency: "ARS" } },
			"changed_since",
		],
	])("the expense %s: nothing is sent", async (_, over, code) => {
		const to = server(over ? [asWas(over)] : []);
		const p = await phone(to, [edit({ amount: "80" })]);
		expect(await p.look()).toMatchObject(refusedAs(code));
		expect(await p.keep()).toMatchObject(refusedAs(code));
		expect(to.writes()).toEqual([]);
		expect(await p.listed()).toEqual(["a1"]);
	});

	it("what belongs together does not come apart: a rate for dollars on pesos, euros on other dollars", async () => {
		for (const [lost, amount] of [
			[{ rateType: "mep" }, { minor: 5000, currency: "ARS" }],
			[{ currency: "EUR" }, { minor: 9000, currency: "USD" }],
		] as const) {
			const to = server([asWas({ amount, updatedAt: "later" })]);
			const p = await phone(to, [edit(lost)]);
			expect(await p.keep()).toMatchObject(refusedAs("changed_since"));
			expect(to.writes()).toEqual([]);
		}
	});

	it("an amount the server rounds in its answer is sent to its last digit, or not at all", async () => {
		const amount = { minor: 1012, currency: "USD" };
		const listed = [edit({ title: "Taxi home" }, { amount: "10.125" })];
		// The same version: this phone was given the row whole.
		const same = server([asWas({ amount })]);
		expect(await (await phone(same, listed)).keep()).toMatchObject({
			ok: true,
		});
		expect(same.writes()[0]?.input).toMatchObject({ amount: "10.125" });
		// Another version: the server is asked which it is.
		const sent = async (exact: string) => {
			const to = server([asWas({ amount, exact, updatedAt: "later" })]);
			const said = await (await phone(to, listed)).keep();
			return [said.ok, to.writes()[0]?.input.amount];
		};
		expect(await sent("10.125")).toEqual([true, "10.125"]);
		expect(await sent("10.12")).toEqual([true, "10.12"]);
		expect(await sent("10.1249")).toEqual([false, undefined]);
	});

	it("another expense that looks alike does not vouch for the amount of this one", async () => {
		const amount = { minor: 1012, currency: "USD" };
		const to = server([
			asWas({ amount, exact: "10.1249", updatedAt: "later" }),
			{ ...asWas({ amount, exact: "10.12" }), id: "e2" },
		]);
		const p = await phone(to, [
			edit({ title: "Taxi home" }, { amount: "10.125" }),
		]);
		expect(await p.keep()).toMatchObject(refusedAs("cannot_keep"));
		expect(to.writes()).toEqual([]);
	});
});

describe("the undo of a Keep", () => {
	it("takes it back and lists the choice again, under a name whose key was never used", async () => {
		const to = server();
		const p = await phone(to, [choice()]);
		const kept = await p.keep();
		expect(await p.undo(kept)).toEqual({ ok: true, value: null });
		expect(to.writes().at(-1)).toEqual({
			name: "expenses.undo",
			key: expect.stringMatching(/^new/),
			input: { token: "made" },
		});
		const listed = await p.listed();
		expect(listed).toEqual([to.writes().at(-1)?.key]);
		to.remove("e1");
		expect(await p.keep(listed[0])).toMatchObject({ ok: true });
		expect(to.row("e1")).toBeDefined();
	});

	it("is listed before it is sent: an answer that is lost leaves the choice", async () => {
		const to = server();
		const p = await phone(to, [choice()]);
		const kept = await p.keep();
		to.before = ({ name }) => {
			if (name === "expenses.undo") throw LOST();
		};
		await expect(p.undo(kept)).rejects.toThrow("Network");
		const listed = await p.listed();
		expect(listed).toEqual([to.writes().at(-1)?.key]);
		// It was not taken back, so there is nothing to do but to say so.
		to.before = () => {};
		expect(await p.keep(listed[0])).toEqual({ ok: true, value: {} });
		expect(await p.listed()).toEqual([]);
	});

	it("refused, the expense stays and nothing is listed", async () => {
		for (const [status, code, said] of [
			[409, "conflict", "changed_since"],
			[404, "not_found", "changed_since"],
			[400, "bad_request", "undo_not_valid"],
		] as const) {
			const to = server();
			const p = await phone(to, [choice()]);
			const kept = await p.keep();
			to.before = ({ name }) => {
				if (name === "expenses.undo") throw refusal(status, code);
			};
			expect(await p.undo(kept)).toMatchObject(refusedAs(said));
			expect(await p.listed()).toEqual([]);
		}
	});

	it("a token of a protected account's Keep is none here", async () => {
		const to = server();
		const p = await phone(to, [choice()]);
		for (const token of ["token", '{"rows":[],"parents":[]}'])
			expect(await (await p.open()).undoKeep(token)).toMatchObject(
				refusedAs("undo_not_valid"),
			);
		expect(to.calls).toEqual([]);
	});
});

describe("what waited for the choice", () => {
	const BASED = {
		...{ id: "e1", title: "Taxi home", amount: "60", currency: "USD" },
		expectedUpdatedAt: MINE.updatedAt,
	};
	/** An edit, and a deletion made over it: each names the version this phone had then. */
	const EDITED = "2026-12-02T17:00:00.000Z";
	const waiting = [
		held(1, "expenses.update", BASED, {
			outcome: {
				ok: true,
				value: { expense: { id: "e1", updatedAt: EDITED }, undo: "u" },
			},
		}),
		held(2, "expenses.delete", {
			params: { id: "e1" },
			query: { expectedUpdatedAt: EDITED },
		}),
	];
	/** Such a server also deletes, and takes a new expense back. */
	const takesBack = () => {
		const to = server();
		to.after = ({ name, input }) => {
			if (name === "expenses.undo") to.remove("e1");
			if (name === "expenses.delete")
				to.remove(String((input.params as Row).id));
		};
		return to;
	};
	const again = async (p: Awaited<ReturnType<typeof phone>>, id: string) =>
		(await p.open()).retry(id, "refused");

	it("is not sent with it, as the sheet did not show it: it stays, and its own Try again works then", async () => {
		const to = takesBack();
		const p = await phone(to, [choice()], waiting);
		expect(await again(p, "k1")).toMatchObject(refusedAs("held"));
		expect(await p.keep()).toMatchObject({ ok: true });
		expect(to.writes().map(({ name }) => name)).toEqual(["expenses.create"]);
		expect(await p.listed()).toEqual(["k1", "k2"]);
		// The deletion was made after the edit.
		expect(await again(p, "k2")).toMatchObject(refusedAs("held"));
		expect(await again(p, "k1")).toMatchObject({ ok: true });
		expect(to.row("e1")).toMatchObject({ title: "Taxi home" });
		const stamp = to.row("e1")?.updatedAt;
		expect(await again(p, "k2")).toMatchObject({ ok: true });
		expect(to.writes().at(-1)?.input).toMatchObject({
			query: { expectedUpdatedAt: stamp },
		});
		expect(await p.listed()).toEqual([]);
	});

	it("Keep, Undo, Keep: it waits again in between, and goes over the version of the second", async () => {
		const to = takesBack();
		const p = await phone(to, [choice()], waiting);
		expect(await p.undo(await p.keep())).toMatchObject({ ok: true });
		expect(to.row("e1")).toBeUndefined();
		const listed = await p.listed();
		expect(listed).toEqual(["k1", "k2", expect.stringMatching(/^new/)]);
		expect(await again(p, "k1")).toMatchObject(refusedAs("held"));
		expect(await p.keep(listed[2])).toMatchObject({ ok: true });
		expect(await again(p, "k1")).toMatchObject({ ok: true });
		expect(to.row("e1")).toMatchObject({ amount: { minor: 6000 } });
		expect(await again(p, "k2")).toMatchObject({ ok: true });
		expect(to.row("e1")).toBeUndefined();
		expect(await p.listed()).toEqual([]);
	});

	it("the new expense is changed elsewhere before this phone has read it: what waited does not go over that", async () => {
		const to = server();
		const p = await phone(to, [choice()], waiting);
		const amount = { minor: 9000, currency: "USD" };
		to.after = ({ name }) => {
			if (name === "expenses.create") to.write({ ...to.row("e1"), amount });
		};
		expect(await p.keep()).toMatchObject({ ok: true });
		expect(await again(p, "k1")).toMatchObject(refusedAs("expense_changed"));
		expect(to.row("e1")).toMatchObject({ title: "Taxi", amount });
	});

	it("the list says that it waits only for as long as it does", async () => {
		const to = takesBack();
		const p = await phone(to, [choice()], waiting);
		const why = async () =>
			(await p.open())
				.issues()
				.flatMap((i) => (i.kind === "refused" ? [i.error.code] : []));
		expect(await why()).toEqual(["held", "held"]);
		const kept = await p.keep();
		// The deletion still waits for the edit.
		expect(await why()).toEqual(["not_sent", "held"]);
		expect(await p.undo(kept)).toMatchObject({ ok: true });
		expect(await why()).toEqual(["held", "held"]);
		expect(await p.keep((await p.listed()).at(-1))).toMatchObject({ ok: true });
		expect(await again(p, "k1")).toMatchObject({ ok: true });
		expect(await why()).toEqual(["not_sent"]);
	});

	it("an Undo that is refused leaves it as the Keep made it", async () => {
		const to = server();
		const p = await phone(to, [choice()], waiting);
		const kept = await p.keep();
		to.before = ({ name }) => {
			if (name === "expenses.undo") throw refusal(409, "conflict");
		};
		expect(await p.undo(kept)).toMatchObject(refusedAs("changed_since"));
		expect(await again(p, "k1")).toMatchObject({ ok: true });
	});

	it("does not go over a field that somebody changed since", async () => {
		const to = server([asWas({ location: "Boedo" })]);
		const p = await phone(
			to,
			[edit({ amount: "80" })],
			[held(1, "expenses.update", BASED)],
		);
		expect(await p.keep()).toMatchObject({ ok: true });
		expect(await again(p, "k1")).toMatchObject(refusedAs("expense_changed"));
		expect(to.row("e1")).toMatchObject({ title: "Taxi", location: "Boedo" });
	});
});

it("stopped at any call or any stored value of a Keep and its Undo, nothing is made twice, and the choice and what waited go on", async () => {
	const EDIT = {
		...{ id: "e1", title: "Taxi home", amount: "60", currency: "USD" },
		expectedUpdatedAt: MINE.updatedAt,
	};
	let stops = 0;
	for (let stop = 1; ; stop++) {
		const to = server();
		const p = await phone(to, [choice()], [held(1, "expenses.update", EDIT)]);
		let steps = 0;
		let isDead = false;
		const step = () => {
			if (isDead || ++steps === stop) {
				isDead = true;
				throw LOST();
			}
		};
		to.before = step;
		to.after = ({ name }) => {
			if (name === "expenses.undo") to.remove("e1");
			step();
		};
		const { set, delete: remove, swap } = p.actions;
		Object.assign(p.actions, {
			set: async (...given: Parameters<typeof set>) => {
				step();
				return set(...given);
			},
			delete: async (...given: Parameters<typeof remove>) => {
				step();
				return remove(...given);
			},
			swap: async (...given: Parameters<typeof swap>) => {
				step();
				return swap(...given);
			},
		});
		try {
			await p.undo(await p.keep());
		} catch {
			stops++;
		}
		// The app starts again, and the person goes on with what is listed.
		Object.assign(p.actions, { set, delete: remove, swap });
		to.before = () => {};
		to.after = () => {};
		const isKept = to.row("e1") !== undefined;
		for (;;) {
			// The choice first: the edit waits for it.
			const issue = (await p.open()).issues().at(-1);
			if (!issue) break;
			expect(
				await (await p.open()).retry(issue.id, issue.kind),
				`stopped at ${stop}`,
			).toMatchObject({ ok: true });
		}
		expect(to.row("e1")).toMatchObject({
			title: "Taxi home",
			amount: { minor: 6000 },
		});
		// One that was there is not made again.
		const made = to.writes().filter(({ name }) => name === "expenses.create");
		const isAnew = made.at(-1)?.key !== made[0]?.key;
		expect(isAnew && isKept).toBe(false);
		if (!isDead) break;
	}
	expect(stops).toBeGreaterThan(10);
});
