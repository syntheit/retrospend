import type { RetrospendClient } from "@retrospend/api-client";
import type { WireRecord } from "@retrospend/api-contract/protection-rows";
import { describe, expect, it } from "vitest";
import { newPeriod } from "../../device-sync/src/period";
import { spend } from "../../device-sync/test/ledger";
import { memoryBackend } from "../../device-sync/test/memory-vault";
import {
	choicesOn,
	endedByB,
	LACKED,
	YES,
} from "../../device-sync/test/suites/end-period";
import { newWorld, ok, type Phone, p } from "../../device-sync/test/world";
import {
	type EndResult,
	endedBefore,
	endedByTurnOff,
	endedByWord,
	endedWithout,
	endPeriod,
} from "./end-period";
import { countToSend, dropAllButRefused, openSendOn } from "./send-on";
import type { TurnResult } from "./turn";

// The end of a period on this phone, over a real store and its vault in memory
// (device-sync/test/world.ts). Over the real routes: src/test/device-server,
// lacking-turn-off.pg.test.ts.

const LOST = () => new TypeError("Network request failed");
interface Call {
	name: string;
	key?: string;
	input: unknown;
}

/** The server with protection off: its rows in the clear, and every call it got. */
function plainServer(rows: readonly WireRecord[]) {
	const calls: Call[] = [];
	const self = {
		calls,
		rows: [...rows],
		receipts: [] as unknown[],
		state: "OFF",
		/** Runs before each call is done; what it throws is what the phone hears. */
		before: async (_name: string) => {},
		after: async (_name: string) => {},
		/** What each write came to: a call again under its key books nothing twice. */
		done: new Map<string, unknown>(),
		sent: () => calls.filter(({ key }) => key !== undefined),
	};
	const answer = (name: string, input: unknown): unknown => {
		if (name === "platform.me") return { protection: self.state };
		if (name === "protection.state")
			return { state: self.state, receipts: self.receipts };
		if (name !== "protection.exportRows") return {};
		const { cursor = "0" } = input as { cursor?: string };
		const at = Number(cursor);
		return {
			rows: self.rows.slice(at, at + 4),
			nextCursor: at + 4 < self.rows.length ? String(at + 4) : null,
		};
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
								input: unknown,
								options: { context?: { idempotencyKey?: string } } = {},
							) => {
								const name = `${group}.${route}`;
								await self.before(name);
								const key = options.context?.idempotencyKey;
								calls.push({ name, input, ...(key && { key }) });
								if (key) self.done.set(key, input);
								const value = answer(name, input);
								await self.after(name);
								return value;
							},
					},
				),
		},
	) as RetrospendClient;
	return Object.assign(self, { api });
}
type Server = ReturnType<typeof plainServer>;

const end = (
	phone: Phone,
	server: Server,
	how?: { without: true },
	isOwn = false,
): Promise<EndResult> =>
	endPeriod({
		api: server.api,
		timed: (run) => run({}),
		store: phone.store,
		isOff: () => server.state === "OFF",
		list: () => listOf(phone, server),
		...(how && { how }),
		isOwn,
	});
let names = 0;
const listOf = (phone: Phone, server: Server) =>
	openSendOn({
		api: server.api,
		timed: (run) => run({}),
		actions: phone.actions,
		now: () => 1_800_000_000_000,
		newName: () => `new${++names}`,
		onProgress: () => {},
	});
const asideKinds = async (phone: Phone) =>
	(await phone.issues()).map(({ kind }) => kind).sort();

/** A's upload B never knew of, and what A did since: a coffee of its own, and three changes that are of no use without the rows of before. */
async function lacking() {
	const w = await newWorld(await memoryBackend());
	const { a, receipt, rows } = await endedByB(w);
	const all = Object.values(await a.rows());
	const taxi = all.find(({ row }) => row.title === "Taxi")?.row.id as string;
	ok(await a.do("expenses.create", spend(w, "Coffee", "3")));
	ok(
		await a.do("expenses.update", {
			...spend(w, "Rent and tax", "1"),
			id: w.id.lunch,
		}),
	);
	ok(
		await a.do("expenses.update", {
			...spend(w, "Taxi home", "120"),
			id: taxi,
		}),
	);
	ok(await a.do("expenses.delete", { params: { id: taxi } }));
	const server = plainServer(rows);
	server.receipts = [receipt];
	return { w, a, server, receipt, taxi };
}
const titlesOf = (calls: readonly Call[]) =>
	calls.map(({ input }) => (input as { title?: string }).title);

describe("turned off by a phone that lacked an upload of this one", () => {
	it("sets aside what the server's rows lack, then sends what waits, and holds what is about a row of a choice", async () => {
		const { a, server } = await lacking();
		expect(await end(a, server)).toEqual({
			ok: false,
			reason: "server_incomplete",
		});
		expect(server.calls.map(({ name }) => name)).toEqual([
			"platform.me",
			"protection.state",
		]);
		const { after } = server;
		let listed: unknown;
		server.after = async (name) => {
			if (name === "expenses.create") listed = await choicesOn(a);
			return after(name);
		};
		expect(await end(a, server, YES)).toMatchObject({ ok: true });
		expect(listed).toEqual(LACKED);
		expect(titlesOf(server.sent())).toEqual(["Coffee"]);

		await dropAllButRefused(a.actions);
		const list = await listOf(a, server);
		const issues = list.issues();
		expect(
			issues.flatMap((i) => (i.kind === "refused" ? [i.error.code] : [])),
		).toEqual(["held", "held", "held"]);
		const choices = issues.flatMap((i) => (i.kind === "set_aside" ? [i] : []));
		expect(choices.map(({ keeps, ended }) => [keeps, ended])).toEqual([
			["export", true],
			["export", true],
			["export", true],
		]);
		expect(await countToSend(a.actions)).toBe(6);
		// Tried again it waits as long as nobody decided about the choice.
		const edits = issues.filter(
			(i) =>
				i.kind === "refused" &&
				(i.action.input as { title?: string }).title === "Rent and tax",
		);
		const { id: edit = "" } = edits[0] ?? {};
		expect(await list.retry(edit, "refused")).toMatchObject({
			ok: false,
			error: { code: "held" },
		});
		const rent = choices.find(({ rows }) =>
			rows.some(
				({ table, change }) => table === "Expense" && change === "edited",
			),
		);
		expect(await list.discard(rent?.id as string, "set_aside")).toBe("done");
		expect(await list.retry(edit, "refused")).toMatchObject({ ok: true });
		expect(titlesOf(server.sent())).toEqual(["Coffee", "Rent and tax"]);
	});

	it("holds a new entry that names a category only the choice has, and sends one that names an account both have", async () => {
		const w = await newWorld(await memoryBackend());
		const { a, receipt, rows } = await endedByB(w);
		const { id: categoryId } = ok<{ id: string }>(
			await a.do("categories.create", { name: "Trips", color: "blue" }),
		);
		await a.sync();
		ok(await a.do("accounts.update", { id: w.id.cash, name: "Wallet" }));
		await a.sync();
		ok(
			await a.do("expenses.create", {
				...spend(w, "Bus", "2"),
				categoryId,
			}),
		);
		// Its account is in a choice too, for its name: the row itself is there.
		ok(await a.do("expenses.create", spend(w, "Coffee", "3")));
		const server = plainServer(rows);
		server.receipts = [receipt];
		expect(await end(a, server, YES)).toMatchObject({ ok: true });
		expect((await choicesOn(a)).flat()).toEqual(
			expect.arrayContaining([
				"added Category Trips",
				"edited AssetAccount Wallet (name)",
			]),
		);
		expect(titlesOf(server.sent())).toEqual(["Coffee"]);
		expect(
			(await listOf(a, server))
				.issues()
				.flatMap((i) => (i.kind === "refused" ? [i.error.code] : [])),
		).toEqual(["held"]);
	});

	it("stopped at any call or any write, nothing is lost, listed twice or sent under two keys", async () => {
		for (const kind of ["write", "before a call", "after a call"] as const) {
			let isDone = false;
			for (let step = 0; !isDone; step++) {
				const { a, server } = await lacking();
				let left = step;
				const stop = async () => {
					if (left-- === 0) throw LOST();
				};
				if (kind === "write") a.faults.crashIn = step;
				if (kind === "before a call") server.before = stop;
				if (kind === "after a call") server.after = stop;
				const first = await end(a, server, YES).catch(() => null);
				isDone = first?.ok === true;
				// What is set aside is stored before anything is sent.
				if (server.sent().length > 0)
					expect(await a.actions.keys("aside:")).toHaveLength(3);
				server.before = async () => {};
				server.after = async () => {};
				a.faults.crashIn = undefined;
				await a.restart();
				const at = `${kind} ${step}`;
				if (!isDone)
					expect(await end(a, server, YES), at).toMatchObject({ ok: true });
				expect(await choicesOn(a), at).toEqual(LACKED);
				expect([...server.done.values()], at).toHaveLength(1);
				const { length } = (await listOf(a, server)).issues();
				expect(length, at).toBe(6);
				expect(step).toBeLessThan(120);
			}
		}
	}, 120_000);

	it("the rows are read once, and again for the receipts of another end", async () => {
		const { a, server, receipt } = await lacking();
		const reads = () =>
			server.calls.filter(({ name }) => name === "protection.exportRows")
				.length;
		server.before = async (name) => {
			if (name === "expenses.create") throw LOST();
		};
		expect(await end(a, server, YES)).toMatchObject({ reason: "offline" });
		const once = reads();
		expect(once).toBeGreaterThan(1);
		expect(await end(a, server, YES)).toMatchObject({ reason: "offline" });
		expect(reads()).toBe(once);
		// The server was restored meanwhile and turned off once more: by then its rows may be others.
		const other = await a.store.period.receiptWithout();
		server.before = async (name) => {
			if (name === "expenses.create") server.receipts = [receipt, other];
		};
		expect(await end(a, server, YES)).toEqual({
			ok: false,
			reason: "server_incomplete",
		});
		server.before = async () => {};
		expect(await end(a, server, YES)).toMatchObject({ ok: true });
		expect(reads()).toBe(2 * once);
		expect(await choicesOn(a)).toEqual(LACKED);
	});

	it("the server says ON again: nothing goes, and nothing more is sent", async () => {
		for (const at of [
			"platform.me",
			"protection.exportRows",
			"expenses.create",
		]) {
			const { a, server } = await lacking();
			const rows = await a.rows();
			server.after = async (name) => {
				if (name !== at) return;
				server.state = "ON";
				if (name === "protection.exportRows")
					throw Object.assign(new Error("on"), {
						status: 409,
						code: "wrong_state",
					});
			};
			expect(await end(a, server, YES), at).toEqual({
				ok: false,
				reason: "changed",
			});
			expect(await a.rows()).toEqual(rows);
			expect(server.sent().length).toBe(at === "expenses.create" ? 1 : 0);
		}
	});

	it("with no answer when the rows are read, nothing is set aside or sent", async () => {
		const { a, server } = await lacking();
		server.before = async (name) => {
			if (name === "protection.exportRows") throw LOST();
		};
		expect(await end(a, server, YES)).toMatchObject({
			ok: false,
			reason: "offline",
		});
		expect(await asideKinds(a)).toEqual([]);
		expect(server.sent()).toEqual([]);
	});
});

it("a receipt that reads whole asks for no rows and no word, and what waits is sent", async () => {
	const w = await newWorld(await memoryBackend());
	const { a, b, rows } = await endedByB(w);
	await b.sync();
	ok(await a.do("expenses.create", spend(w, "Coffee", "3")));
	const server = plainServer(rows);
	server.receipts = [await b.store.period.receiptFor()];
	expect(await end(a, server)).toMatchObject({ ok: true });
	expect(server.calls.map(({ name }) => name)).not.toContain(
		"protection.exportRows",
	);
	expect(titlesOf(server.sent())).toEqual(["Coffee"]);
	expect(await a.issues()).toEqual([]);
});

describe("turned off by this phone without the lost records", () => {
	const OFF: TurnResult = { ok: true };
	it("what it handed back in this run is not held against the server's rows; what somebody else ended is", async () => {
		for (const handedBack of [true, false]) {
			const { a, server } = await lacking();
			const waiting = 4;
			const result = await endedWithout(
				OFF,
				{ handedBack, waiting },
				{
					api: server.api,
					timed: (run) => run({}),
					store: a.store,
					isOff: () => true,
					list: () => listOf(a, server),
					how: YES,
				},
			);
			expect(result).toMatchObject({ ok: true });
			expect(await choicesOn(a)).toEqual(handedBack ? [] : LACKED);
			expect(titlesOf(server.sent())).toContain("Coffee");
		}
	});

	it("with nothing waiting its own is over at once, and somebody else's is not", async () => {
		const { a, server } = await lacking();
		const parts = {
			api: server.api,
			timed: (run: (o: object) => Promise<never>) => run({}),
			store: a.store,
			isOff: () => true,
			list: () => listOf(a, server),
			how: YES,
		} as never;
		const own = { handedBack: true, waiting: 0 };
		expect(await endedWithout(OFF, own, parts)).toMatchObject({ ok: true });
		expect(server.calls).toEqual([]);
		const other = { handedBack: false, waiting: 0 };
		expect(await endedWithout(OFF, other, parts)).toMatchObject({ ok: true });
		expect(await choicesOn(a)).toEqual(LACKED);
		const refused: TurnResult = { ok: false, reason: "offline" };
		expect(await endedWithout(refused, own, parts)).toBe(refused);
	});
});

it("no other way makes the result that lets the rows go", () => {
	expect(endedByTurnOff({ ok: true })).toMatchObject({ ok: true });
	const refused: TurnResult = { ok: false, reason: "changed" };
	expect(endedByTurnOff(refused)).toBe(refused);
	expect(endedBefore({ flow: "off" })).not.toBeNull();
	expect(endedBefore({ flow: "on" })).toBeNull();
	expect(endedBefore(null)).toBeNull();
});

describe("ended by the person's word, on a phone in no period", () => {
	/** Turned on again and off once more, before this phone pulled anything of it. */
	async function between() {
		const given = await lacking();
		const { w, a, server, receipt } = given;
		await w.restore([]);
		await w.upload(server.rows, newPeriod(p));
		await a.sync();
		expect(await a.store.period.startOver([receipt], YES)).toBe(true);
		const c = await w.fresh();
		server.receipts.push(await c.store.period.receiptFor());
		return given;
	}
	const byWord = (phone: Phone, server: Server, holdsRows = true) =>
		endedByWord(
			{
				api: server.api,
				timed: (run) => run({}),
				store: phone.store,
				isOff: () => server.state === "OFF",
				list: () => listOf(phone, server),
			},
			{ holdsRows },
		);

	it("sets aside what it still held for the next vault, and sends what waits", async () => {
		const { a, server } = await between();
		// No receipt of the server's is of a period it is in.
		expect(await end(a, server, YES)).toMatchObject({
			reason: "server_incomplete",
		});
		expect(await byWord(a, server)).toMatchObject({ ok: true });
		expect(await choicesOn(a)).toEqual(LACKED);
		expect(titlesOf(server.sent())).toEqual(["Coffee"]);
	});

	it("nothing goes when the server's rows could not be read, or it says ON again", async () => {
		const { a, server } = await between();
		server.before = async (name) => {
			if (name === "protection.exportRows") throw LOST();
		};
		expect(await byWord(a, server)).toMatchObject({ reason: "offline" });
		server.before = async () => {};
		server.state = "ON";
		expect(await byWord(a, server)).toMatchObject({ reason: "changed" });
		expect(server.sent()).toEqual([]);
	});

	it("one that holds nothing asks the server nothing, and one in a period can't", async () => {
		const w = await newWorld(await memoryBackend());
		const { a, rows } = await endedByB(w);
		const server = plainServer(rows);
		const fresh = w.phone();
		await fresh.restart();
		expect(await byWord(fresh, server, false)).toMatchObject({ ok: true });
		for (const holdsRows of [true, false])
			expect(await byWord(a, server, holdsRows)).toMatchObject({
				reason: "server_incomplete",
			});
		expect(server.calls).toEqual([]);
	});
});

it("no change that waits is held for a row that only goes by another name under the new keys", async () => {
	const w = await newWorld(await memoryBackend());
	const { a, receipt, rows } = await endedByB(w);
	// It names an account that both have, and was made before the keys changed.
	ok(await a.do("expenses.create", spend(w, "Coffee", "3")));
	await w.newKeySet();
	await w.restore([]);
	await w.upload(rows, newPeriod(p));
	expect(await a.sync()).toMatchObject({ otherPeriod: true });
	const server = plainServer(rows);
	server.receipts = [receipt];
	expect(await end(a, server, YES)).toMatchObject({ ok: true });
	expect(await choicesOn(a)).toEqual(LACKED);
	expect(titlesOf(server.sent())).toEqual(["Coffee"]);
});
