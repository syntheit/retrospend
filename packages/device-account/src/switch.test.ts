import type { WireRecord } from "@retrospend/api-contract/protection-rows";
import type { ProtectedStore } from "@retrospend/device-sync/types";
import { describe, expect, it } from "vitest";
import { receiptServer, standInTag } from "../test/receipt-server";
import type { Marker } from "./durable-part";
import { type Receipt, receiptsOf } from "./receipts";
import { type OffParts, settleOff, turnOff } from "./switch";
import type { Progress } from "./turn";

// The whole flows are tested over the real routes
// (src/test/device-server/protection-switch.pg.test.ts). Here: a server that
// asks the phone to wait, lies, or never answers, which only a stand-in can do
// on cue.

const refusal = (status: number, code: string, data?: object) =>
	Object.assign(new Error(code), { status, code, data });
const tooMany = (retryAfter: number) =>
	refusal(429, "rate_limited", { retryAfter });
const LOST = new TypeError("Network request failed");
const ROWS = 600;
/** The head the phone holds, and the highest it ever confirmed. */
const HEAD = 9;

/** A phone with 600 rows; `refuse` answers the seconds to wait for the nth page it is sent, or 0. */
function world(refuse: (call: number) => number = () => 0) {
	const slept: number[] = [];
	const progress: Progress[] = [];
	const calls: string[] = [];
	const keys: string[] = [];
	const server = {
		...receiptServer(),
		state: "ON" as "ON" | "OFF" | null,
		/** What was staged and not dropped, a run before this one's too. */
		staged: [] as unknown[],
		/** Answers a commit; without it, it happens. */
		onCommit: undefined as undefined | ((tries: number) => void),
	};
	const phone = {
		secret: new Uint8Array(32).fill(3) as Uint8Array | null,
		mark: HEAD,
		unsent: 0,
		raise: async () => {},
		authKey: "k" as string | null,
	};
	let marker: Marker | null = null;
	let sends = 0;
	let commits = 0;
	const parts = (): OffParts => ({
		api: {
			platform: {
				me: async () => {
					if (server.state === null) throw LOST;
					return { protection: server.state };
				},
			},
			protection: {
				stageRows: async ({ rows }: { rows: unknown[] }) => {
					const wait = refuse(++sends);
					if (wait) throw tooMany(wait);
					server.staged.push(...rows);
				},
				turnOff: (
					body: { receipt?: Receipt },
					{ context }: { context: { idempotencyKey: string } },
				) => {
					keys.push(context.idempotencyKey);
					return server.commit(body, async () => {
						calls.push("commit");
						server.onCommit?.(++commits);
						server.state = "OFF";
					});
				},
				dropStagedRows: async () => {
					calls.push("drop");
					server.staged.length = 0;
				},
			},
		} as never,
		timed: {
			short: (run) => run({}),
			long: (run) => run({}),
		},
		host: {
			sleep: async (ms: number) => void slept.push(ms),
			warn: () => undefined,
		} as never,
		authKey: phone.authKey,
		unsent: async () => phone.unsent,
		marker: {
			get: async () => marker,
			set: async (next: Marker | null) => {
				marker = next;
			},
		},
		newKey: () => `key${keys.length}`,
		onProgress: (p: Progress) => void progress.push(p),
		signal: new AbortController().signal,
		receipts: receiptsOf({
			userId: "u",
			secret: async () => phone.secret,
			mark: async () => phone.mark,
			given: async () => {
				if (server.state === null) throw LOST;
				return server.given;
			},
			tag: standInTag,
		}),
		async raiseHead() {
			calls.push("raise");
			await phone.raise();
		},
	});
	const rows = Array.from({ length: ROWS }, (_, i) => ({
		table: "Expense",
		row: { id: String(i) },
	})) as unknown as WireRecord[];
	return {
		slept,
		progress,
		server,
		phone,
		calls,
		keys,
		marker: () => marker,
		settle: () => settleOff(parts()),
		off: () =>
			turnOff({
				...parts(),
				store: {
					sync: async () => ({ status: "ok" }),
					issues: async () => [],
				} as unknown as ProtectedStore,
				confirmed: async () => ({
					rows,
					digest: "d",
					head: { id: "h", version: HEAD },
				}),
			}),
	};
}
const tagFor = (secret: number, head: number, userId = "u") =>
	standInTag(new Uint8Array(32).fill(secret), userId, head);

it("waits as long as the server says between pages, and goes on with every row", async () => {
	const w = world((call) => ({ 1: 42, 3: 60 })[call] ?? 0);
	expect(await w.off()).toEqual({ ok: true });
	expect(w.slept).toEqual([42_000, 60_000]);
	expect(w.server.staged).toHaveLength(ROWS);
	expect(w.calls).toEqual(["drop", "commit"]);
	expect(w.progress.filter((p) => p.step === "reading")).toEqual([
		{ step: "reading", done: 0, total: ROWS },
		{ step: "reading", done: 250, total: ROWS },
		{ step: "reading", done: 500, total: ROWS },
	]);
});

it.each([
	["asks for longer than a minute", () => 900, 0],
	["never lets it through", () => 5, 3],
])(
	"gives up, says why and leaves nothing staged when the server %s",
	async (_how, refuse, waits) => {
		const w = world(refuse);
		expect(await w.off()).toEqual({
			ok: false,
			reason: "failed",
			detail: "rate_limited",
		});
		expect(w.slept).toHaveLength(waits);
		expect(w.calls).toEqual(["drop", "drop"]);
	},
);

it("drops what an earlier run left staged before it stages again", async () => {
	const w = world();
	w.server.staged.push({ table: "Expense", row: { id: "left" } });
	expect(await w.off()).toEqual({ ok: true });
	expect(w.server.staged).toHaveLength(ROWS);
});

describe("a server that says OFF", () => {
	const kept = async (w: ReturnType<typeof world>) => {
		expect(await w.off()).toEqual({ ok: false, reason: "server_incomplete" });
		expect(w.calls).not.toContain("commit");
		expect(await w.settle()).toBe("kept");
	};

	it("proves nothing without a receipt: a lie, or a backup from before it was turned on", async () => {
		const w = world();
		w.server.state = "OFF";
		await kept(w);
	});

	it.each([
		["another period", 4, HEAD],
		["a head older than this phone once confirmed", 3, HEAD - 1],
	])("proves nothing with a receipt of %s", async (_of, secret, head) => {
		const w = world();
		w.server.state = "OFF";
		w.server.given.push({ head, tag: await tagFor(secret, head) });
		await kept(w);
	});

	it("proves nothing to a phone that has no secret of its own", async () => {
		const w = world();
		w.server.state = "OFF";
		w.server.given.push({ head: HEAD, tag: await tagFor(3, HEAD) });
		w.phone.secret = null;
		await kept(w);
	});

	it("is believed with a receipt of this period among others, for the head this phone has or a newer one", async () => {
		const w = world();
		w.server.state = "OFF";
		w.server.given.push(
			{ head: 40, tag: await tagFor(4, 40) },
			{ head: HEAD + 2, tag: await tagFor(3, HEAD + 2) },
		);
		w.phone.authKey = null;
		expect(await w.off()).toEqual({ ok: false, reason: "password" });
		w.phone.authKey = "k";
		w.phone.unsent = 1;
		expect(await w.off()).toEqual({ ok: false, reason: "unsent_changes" });
		w.phone.unsent = 0;
		expect(await w.off()).toEqual({ ok: true });
		expect(w.calls).not.toContain("commit");
	});
});

describe("a commit without an answer", () => {
	it("asks again under the same key for as long as the first one is still at work", async () => {
		const w = world();
		w.server.onCommit = (tries) => {
			if (tries === 1) throw LOST;
			if (tries < 40) throw refusal(409, "idempotency_in_progress");
		};
		expect(await w.off()).toEqual({ ok: true });
		expect(new Set(w.keys).size).toBe(1);
		expect(w.keys).toHaveLength(40);
	});

	it("does not count those against the tries it has for a lost connection", async () => {
		const w = world();
		w.server.onCommit = (tries) => {
			if (tries > 1 && tries < 7) throw refusal(409, "idempotency_in_progress");
			throw LOST;
		};
		expect(await w.off()).toEqual({ ok: false, reason: "offline" });
		// Lost three times, and five answers in between that it still runs.
		expect(w.keys).toHaveLength(8);
	});

	/** The commit went out and no answer came, then or to the question after it. */
	async function lost(happened: boolean) {
		const w = world();
		w.server.onCommit = () => {
			w.server.state = null;
			throw LOST;
		};
		expect(await w.off()).toEqual({ ok: false, reason: "offline" });
		expect(w.marker()).toMatchObject({ flow: "off", sent: "key0" });
		expect(await w.settle()).toBeNull();
		w.server.state = happened ? "OFF" : "ON";
		if (happened)
			w.server.given.push({ head: HEAD, tag: await tagFor(3, HEAD) });
		return w;
	}

	it("is settled by its own receipt on the server", async () => {
		expect(await (await lost(true)).settle()).toBe("off");
	});

	it("is settled by the server without it once the head was raised, so it can never happen later", async () => {
		const w = await lost(false);
		w.phone.raise = async () => {
			throw LOST;
		};
		expect(await w.settle()).toBeNull();
		w.phone.raise = async () => {};
		w.calls.length = 0;
		expect(await w.settle()).toBe("on");
		expect(w.calls).toEqual(["raise"]);
	});

	it("that was refused raises the head at once, and stays unsettled until that worked", async () => {
		const w = world();
		w.server.onCommit = () => {
			throw refusal(409, "protection_rows_changed");
		};
		expect(await w.off()).toEqual({ ok: false, reason: "changed" });
		expect(w.calls).toContain("raise");
		expect(w.marker()).toBeNull();
		w.phone.raise = async () => {
			throw LOST;
		};
		expect(await w.off()).toEqual({ ok: false, reason: "changed" });
		expect(w.marker()).toMatchObject({ flow: "off" });
	});
});
