import type { RetrospendClient } from "@retrospend/api-client";
import { memoryStore } from "@retrospend/device-sync";
import { describe, expect, it } from "vitest";
import {
	countSendable,
	countToSend,
	dropAllButRefused,
	openSendOn,
} from "./send-on";

// Over the real routes: src/test/device-server/send-on.pg.test.ts. Here: what
// must never become a request.

const entry = (n: number, route: string, over: object = {}) => [
	`action:${String(n).padStart(12, "0")}`,
	{
		n,
		action: {
			key: `k${n}`,
			route: route.split("."),
			input: {},
			at: "",
			seed: "",
			...over,
		},
		zone: "UTC",
		outcome: { ok: true, value: null },
	},
];
const ASIDE = {
	id: "a1",
	at: "2026-12-24T10:00:00.000Z",
	rows: [{ table: "Expense", change: "added", mine: { title: "Taxi" } }],
	parents: [],
};

type Answers = Record<string, (input: unknown) => unknown>;
async function world(rows: unknown[][], answers: Answers = {}) {
	const actions = memoryStore();
	for (const [key, value] of rows)
		await actions.set(key as string, JSON.stringify(value));
	const sent: string[] = [];
	const api = new Proxy(
		{},
		{
			get: (_, group: string) =>
				new Proxy(
					{},
					{
						get: (_g, name: string) => async (input: unknown) => {
							sent.push(`${group}.${name}`);
							return answers[`${group}.${name}`]?.(input) ?? {};
						},
					},
				),
		},
	) as RetrospendClient;
	const open = () =>
		openSendOn({
			api,
			timed: (run) => run({}),
			actions,
			now: () => 1_800_000_000_000,
			newName: () => "new",
			onProgress: () => {},
		});
	return { actions, sent, open };
}

it("a Keep is never sent: the choice is the person's again, and outlives the protected account", async () => {
	const w = await world([
		["aside:a1", ASIDE],
		entry(1, "sync.keep", { key: "keep:a1", input: { rows: ASIDE.rows } }),
		entry(2, "expenses.create", { input: { title: "Tea" } }),
	]);
	expect(await countToSend(w.actions)).toBe(2);
	const list = await w.open();
	await list.sendAll();
	expect(w.sent).toEqual(["expenses.create"]);
	const listed = [
		{
			id: "a1",
			kind: "set_aside",
			at: ASIDE.at,
			rows: ASIDE.rows,
			keeps: "export",
		},
	];
	expect(list.issues()).toEqual(listed);
	expect(await list.retry("a1", "set_aside")).toMatchObject({
		ok: false,
		error: { code: "not_listed" },
	});
	expect(w.sent).toHaveLength(1);

	await dropAllButRefused(w.actions);
	const after = await w.open();
	expect(after.issues()).toEqual(listed);
	expect(await countToSend(w.actions)).toBe(1);
	// The list said something else of it: nothing is lost.
	expect(await after.discard("a1", "refused")).toBe("not_listed");
	expect(await countToSend(w.actions)).toBe(1);
	expect(await after.discard("a1", "set_aside")).toBe("done");
	expect(await after.discard("a1", "set_aside")).toBe("not_listed");
	expect((await w.open()).issues()).toEqual([]);
	expect(await w.actions.keys("")).not.toContain("aside:a1");
});

it("a change there was nothing to send of, in a vault nobody proves any more, is counted and sent like the others", async () => {
	const [key, tea] = entry(1, "expenses.create", { input: { title: "Tea" } });
	const w = await world([[key, { ...(tea as object), isIdle: true }]]);
	expect(await countToSend(w.actions)).toBe(1);
	expect(await countSendable(w.actions)).toBe(1);
	await (await w.open()).sendAll();
	expect(w.sent).toEqual(["expenses.create"]);
	expect(await countToSend(w.actions)).toBe(0);
});

it("a Keep that was taken out again before either was sent leaves the one choice, and nothing else", async () => {
	const again = { ...ASIDE, id: "u1", undone: true };
	const undo = entry(2, "sync.undo", { key: "u1", input: { token: "t" } });
	Object.assign(undo[1] as object, {
		undoes: { key: "keep:a1", token: "undo" },
	});
	const w = await world([
		["aside:a1", ASIDE],
		["aside:u1", again],
		entry(1, "sync.keep", { key: "keep:a1", input: { rows: ASIDE.rows } }),
		undo,
	]);
	expect(await countToSend(w.actions)).toBe(1);
	const list = await w.open();
	await list.sendAll();
	expect(w.sent).toEqual([]);
	expect(list.issues()).toMatchObject([{ id: "a1", kind: "set_aside" }]);
	await dropAllButRefused(w.actions);
	expect(await w.actions.keys("")).toEqual(["aside:a1"]);
	expect(await countToSend(w.actions)).toBe(1);
});

it("what the phone did by itself is not sent, and what only a phone knows is listed", async () => {
	const w = await world([
		entry(1, "recurring.confirm", { job: "post" }),
		entry(2, "phone.setLinks", { input: { expense: { id: "e" } } }),
	]);
	expect(await countToSend(w.actions)).toBe(1);
	const list = await w.open();
	await list.sendAll();
	expect(w.sent).toEqual([]);
	expect(list.issues()).toMatchObject([
		{ kind: "refused", action: { route: ["phone", "setLinks"] } },
	]);
	// Under another kind it is another issue.
	const { id } = list.issues()[0] as { id: string };
	const code = async (kind: "refused" | "set_aside") =>
		(await list.retry(id, kind)) as { error: { code: string } };
	expect((await code("set_aside")).error.code).toBe("not_listed");
	expect((await code("refused")).error.code).toBe("no_route");
});

describe("a change the server has already, though the phone never heard so", () => {
	const MINE = {
		id: "e1",
		title: "Lunch alone",
		updatedAt: "2026-12-02",
		version: 4,
	};
	const edit = () => {
		const [key, value] = entry(1, "expenses.update", {
			input: { id: "e1", title: "Lunch alone" },
		}) as [string, object];
		const outcome = { ok: true, value: { expense: MINE, undo: "u" } };
		return [key, { ...value, outcome }];
	};
	const refuse = (status: number, code: string) => () => {
		throw Object.assign(new Error(code), { status, code });
	};

	it("is not listed: the row is as this phone left it", async () => {
		const w = await world([edit()], {
			"expenses.update": refuse(409, "conflict"),
			"expenses.get": () => ({ ...MINE, updatedAt: "later", version: 5 }),
		});
		const list = await w.open();
		await list.sendAll();
		expect(list.issues()).toEqual([]);
		expect(await countToSend(w.actions)).toBe(0);
	});

	it("is not listed when a later edit of the same upload is what the server has", async () => {
		const later = { ...MINE, title: "Lunch for two", version: 5 };
		const [key, value] = entry(2, "expenses.update", {
			input: { id: "e1", title: "Lunch for two" },
		}) as [string, object];
		const second = [
			key,
			{ ...value, outcome: { ok: true, value: { expense: later, undo: "u" } } },
		];
		const w = await world([edit(), second], {
			"expenses.update": refuse(409, "conflict"),
			"expenses.get": () => ({ ...later, updatedAt: "later" }),
		});
		const list = await w.open();
		await list.sendAll();
		expect(list.issues()).toEqual([]);
	});

	it("is not listed for a recurring item, whose answer is the row itself", async () => {
		const rent = { id: "r1", name: "Rent", amount: { minor: 1 }, version: 2 };
		const [key, value] = entry(1, "recurring.update", {
			input: { id: "r1", amount: "260000" },
		}) as [string, object];
		const w = await world(
			[[key, { ...value, outcome: { ok: true, value: rent } }]],
			{
				"recurring.update": refuse(409, "conflict"),
				"recurring.get": () => ({ ...rent, version: 3 }),
			},
		);
		const list = await w.open();
		await list.sendAll();
		expect(list.issues()).toEqual([]);
	});

	it("is listed when the row is another one, or is gone", async () => {
		for (const get of [
			() => ({ ...MINE, title: "Lunch with Ana" }),
			refuse(404, "not_found"),
		]) {
			const w = await world([edit()], {
				"expenses.update": refuse(409, "conflict"),
				"expenses.get": get,
			});
			const list = await w.open();
			await list.sendAll();
			expect(list.issues()).toHaveLength(1);
		}
	});

	it("a delete of a row that is gone is done", async () => {
		const gone = entry(1, "expenses.delete", {
			input: { params: { id: "e1" }, query: {} },
		});
		const w = await world([gone], {
			"expenses.delete": refuse(404, "not_found"),
		});
		const list = await w.open();
		await list.sendAll();
		expect(list.issues()).toEqual([]);
	});
});

it("never counts too few when one of the phone's own jobs is sent while it counts", async () => {
	for (const after of ["action:", "issue:", "aside:"]) {
		const own = entry(1, "expenses.create", { job: {} });
		const w = await world([own, entry(2, "expenses.create")]);
		let isDone = false;
		const changing = {
			...w.actions,
			keys: async (under: string) => {
				const keys = await w.actions.keys(under);
				if (!isDone && `${under}:`.startsWith(after)) {
					isDone = true;
					await w.actions.set(
						own[0] as string,
						JSON.stringify({ ...(own[1] as object), sentAt: 1 }),
					);
				}
				return keys;
			},
		};
		expect(await countToSend(changing), after).toBe(1);
		expect(isDone, after).toBe(true);
	}
});

it("offers as sendable only what sending then puts on the server", async () => {
	const rent = { id: "rent", title: "Rent" };
	const refused = {
		n: 1,
		action: { key: "gone", route: ["expenses", "create"], input: rent },
		outcome: { ok: true, value: rent },
	};
	const [key, held] = entry(2, "expenses.update", { input: { id: "rent" } });
	const w = await world([
		[
			"issue:gone",
			{
				id: "gone",
				kind: "refused",
				action: refused.action,
				error: { code: "invalid", status: 400 },
				entry: refused,
			},
		],
		["aside:a1", ASIDE],
		// Builds on the refused one, and one that builds on a row that one made.
		[
			key,
			{ ...(held as object), outcome: { ok: true, value: { id: "made" } } },
		],
		entry(3, "expenses.update", { input: { id: "made" } }),
		entry(4, "sync.keep", { key: "keep:a1", input: {} }),
		entry(5, "expenses.create", { job: {} }),
		entry(6, "expenses.create", { input: { title: "Tea" } }),
		// What only a phone knows, and one that builds on it.
		entry(7, "phone.setLinks", { input: { id: "linked" } }),
		entry(8, "expenses.update", { input: { id: "linked" } }),
	]);
	const offered = await countSendable(w.actions);
	await (await w.open()).sendAll();
	expect(offered).toBe(w.sent.length);
});

it("a change the server refused stays for the person to decide about when the rest of the protected account goes", async () => {
	const refused = (n: number, title: string) =>
		entry(n, "expenses.create", { input: { title } });
	const w = await world(
		[
			refused(1, "Lunch"),
			// What the protected account itself listed, of the vault it had.
			["issue:old", { id: "old", kind: "conflict", at: ASIDE.at }],
			["vault", { head: "h" }],
		],
		{
			"expenses.create": () => {
				throw Object.assign(new Error("gone"), {
					status: 400,
					code: "invalid_category",
				});
			},
		},
	);
	const list = await w.open();
	await list.sendAll();
	const listed = [{ kind: "refused", action: { input: { title: "Lunch" } } }];
	expect(list.issues()).toMatchObject(listed);

	await dropAllButRefused(w.actions);
	expect(await w.actions.keys("")).toEqual(["issue:k1"]);
	expect(await countToSend(w.actions)).toBe(1);
	expect((await w.open()).issues()).toMatchObject(listed);
});
