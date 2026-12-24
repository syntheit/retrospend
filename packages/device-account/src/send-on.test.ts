import type { RetrospendClient } from "@retrospend/api-client";
import { memoryStore } from "@retrospend/device-sync";
import { expect, it } from "vitest";
import { countToSend, dropAllButRefused, openSendOn } from "./send-on";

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

async function world(rows: (readonly [string, unknown])[] | unknown[][]) {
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
						get: (_g, name: string) => async () => {
							sent.push(`${group}.${name}`);
							return {};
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
		{ id: "a1", kind: "set_aside", at: ASIDE.at, rows: ASIDE.rows },
	];
	expect(list.issues()).toEqual(listed);
	expect(await list.retry("a1")).toMatchObject({ ok: false });
	expect(w.sent).toHaveLength(1);

	await dropAllButRefused(w.actions);
	const after = await w.open();
	expect(after.issues()).toEqual(listed);
	expect(await countToSend(w.actions)).toBe(1);
	await after.discard("a1");
	expect((await w.open()).issues()).toEqual([]);
	expect(await w.actions.keys("")).not.toContain("aside:a1");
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
});
