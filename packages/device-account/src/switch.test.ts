import type { WireRecord } from "@retrospend/api-contract/protection-rows";
import { refuseRowsBack } from "@retrospend/device-server/turn-off";
import type { ProtectedStore } from "@retrospend/device-sync/types";
import { describe, expect, it } from "vitest";
import type { Marker } from "./durable-part";
import type { Progress } from "./turn";
import {
	dropLeftStaged,
	handBack,
	type OffParts,
	settleOff,
	turnOff,
} from "./turn-off";

// The whole flows are tested over the real routes
// (src/test/device-server/protection-*.pg.test.ts). Here: a server that
// asks the phone to wait, lies, or never answers, which only a stand-in can do
// on cue.

const refusal = (status: number, code: string, data?: object) =>
	Object.assign(new Error(code), { status, code, data });
const tooMany = (retryAfter: number) =>
	refusal(429, "rate_limited", { retryAfter });
const LOST = new TypeError("Network request failed");
const ROWS = 600;
/** The head whose rows go back. */
const HEAD = 9;

/** A phone with 600 rows; `refuse` answers the seconds to wait for the nth page it is sent, or 0. */
function world(refuse: (call: number) => number = () => 0) {
	const slept: number[] = [];
	const progress: Progress[] = [];
	const calls: string[] = [];
	const keys: string[] = [];
	let made = 0;
	const server = {
		state: "ON" as "ON" | "OFF" | null,
		/** What was staged and not dropped, a run before this one's too. */
		staged: [] as unknown[],
		/** How large the largest page was, in characters. */
		largest: 0,
		/** Runs before the server drops what was staged. */
		onDrop: undefined as undefined | (() => Promise<void>),
		/** Whether the connection is gone, asked at each call about staged rows. */
		isCut: undefined as undefined | (() => boolean),
		/** Runs before the server shows its receipts. */
		onState: undefined as undefined | (() => void),
		/** Answers a commit; without it, it happens. */
		onCommit: undefined as undefined | ((tries: number) => void),
	};
	const phone = {
		/** Whether one of the server's receipts says that this phone's period ended. */
		fits: false,
		/** The server has the vault of a later period, and proves that this one ended. */
		isOver: false,
		unsent: 0,
		raise: async () => true,
		authKey: "k" as string | null,
		isAppCurrent: true,
		/** How a sync ends, and what the store lists after it. */
		sync: "ok" as string,
		issues: [] as { id: string; kind: string; mayLeave?: true }[],
		rows: ROWS as number | "settings",
		/** What every row but the first has in it. */
		filling: undefined as undefined | string,
		noReceipt: false,
		/** Records the store says another phone may have a newer copy of. */
		owed: [] as string[],
		/** What `confirmed` answers at the nth look, when not the same as before. */
		moved: undefined as
			| undefined
			| ((look: number) => {
					version?: number;
					digest?: string;
					seal?: string;
			  }),
	};
	let marker: Marker | null = null;
	let mayBeStaged: string | null = null;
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
				stageRows: async (
					{ rows }: { rows: unknown[] },
					{ context }: { context: { turnOff?: object } },
				) => {
					// As the app's client does, last before a request.
					refuseRowsBack(["protection", "stageRows"], "mine", context.turnOff);
					if (server.isCut?.()) throw LOST;
					const wait = refuse(++sends);
					if (wait) throw tooMany(wait);
					server.staged.push(...rows);
					server.largest = Math.max(
						server.largest,
						JSON.stringify(rows).length,
					);
				},
				state: async () => {
					server.onState?.();
					if (server.state === null) throw LOST;
					return { state: server.state, receipts: [] };
				},
				turnOff: async (
					body: { receipt: unknown; nothingToRestore?: true },
					{ context }: { context: { idempotencyKey: string } },
				) => {
					keys.push(context.idempotencyKey);
					calls.push(body.nothingToRestore ? "commit nothing" : "commit");
					expect(body.receipt).toEqual({ head: HEAD, tag: "t" });
					server.onCommit?.(++commits);
					server.state = "OFF";
				},
				dropStagedRows: async () => {
					if (server.isCut?.()) throw LOST;
					await server.onDrop?.();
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
		scope: "mine",
		staged: {
			get: async () => mayBeStaged,
			set: async (next: string | null) => {
				mayBeStaged = next;
			},
		},
		isAppCurrent: async () => phone.isAppCurrent,
		newKey: () => `key${++made}`,
		onProgress: (p: Progress) => void progress.push(p),
		signal: new AbortController().signal,
		store: {
			sync: async () => ({ status: phone.sync }),
			issues: async () => phone.issues,
			period: {
				fits: async () => phone.fits,
				owed: async () => phone.owed,
				receiptFor: async (head: number) => {
					calls.push("tag");
					return phone.noReceipt ? null : { head, tag: "t" };
				},
				raiseHead: () => {
					calls.push("raise");
					return phone.raise();
				},
				startOver: async () => {
					calls.push("start over");
					return phone.isOver;
				},
			},
		} as unknown as ProtectedStore,
	});
	let looks = 0;
	const rows = Array.from({ length: ROWS }, (_, i) => ({
		table: i === 0 ? "User" : "Expense",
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
		leave: (left: Marker) => {
			marker = left;
		},
		settle: () => settleOff(parts()),
		mayBeStaged: () => mayBeStaged !== null,
		clean: () => dropLeftStaged(parts()),
		/** The turn-off without the lost records, whose rows are not looked at here. */
		without: () =>
			handBack(parts(), {
				take: async () => ({
					rows,
					digest: "d",
					head: { id: "h", version: HEAD, seal: "n" },
				}),
				receipt: async (head) =>
					phone.noReceipt ? null : ({ head, tag: "t" } as never),
				how: { without: true },
			}),
		off: (over: Partial<OffParts> = {}) =>
			turnOff({
				...parts(),
				...over,
				confirmed: async () => {
					const {
						version = HEAD,
						digest = "d",
						seal = "n",
					} = phone.moved?.(++looks) ?? {};
					const { filling } = phone;
					const all = filling
						? rows.map((r) => ({ ...r, row: { ...r.row, filling } }))
						: rows;
					return {
						rows: phone.rows === "settings" ? all.slice(0, 1) : all,
						digest,
						head: { id: "h", version, seal },
					};
				},
			}),
	};
}
it("waits as long as the server says between pages, and goes on with every row", async () => {
	const w = world((call) => ({ 1: 42, 3: 60 })[call] ?? 0);
	expect(await w.off()).toEqual({ ok: true });
	expect(w.slept).toEqual([42_000, 60_000]);
	expect(w.server.staged).toHaveLength(ROWS);
	expect(w.calls).toEqual(["drop", "tag", "commit"]);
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
			nothingSent: true,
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
	it("proves nothing without a receipt that fits, and the phone gives up nothing", async () => {
		const w = world();
		w.server.state = "OFF";
		w.phone.fits = false;
		expect(await w.off()).toEqual({ ok: false, reason: "server_incomplete" });
		expect(w.calls).not.toContain("commit");
		expect(await w.settle()).toBeNull();
	});

	it("is believed with one, after the password and with nothing unsent", async () => {
		const w = world();
		w.server.state = "OFF";
		w.phone.fits = true;
		w.phone.authKey = null;
		expect(await w.off()).toEqual({ ok: false, reason: "password" });
		w.phone.authKey = "k";
		w.phone.unsent = 1;
		expect(await w.off()).toEqual({ ok: false, reason: "unsent_changes" });
		expect(await w.settle()).toBeNull();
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
		expect(w.marker()).toMatchObject({ flow: "off", sent: w.keys[0] });
		expect(await w.settle()).toBeNull();
		w.server.state = happened ? "OFF" : "ON";
		w.phone.fits = happened;
		return w;
	}

	it("is settled by its own receipt on the server", async () => {
		expect(await (await lost(true)).settle()).toBe("off");
	});

	it("is settled by the server without it once the head was raised, so it can never happen later", async () => {
		const w = await lost(false);
		for (const raise of [
			async () => false,
			async () => {
				throw LOST;
			},
		]) {
			w.phone.raise = raise;
			expect(await w.settle()).toBeNull();
		}
		w.phone.raise = async () => true;
		w.calls.length = 0;
		expect(await w.settle()).toBe("on");
		expect(w.calls).toEqual(["raise", "drop"]);
	});

	it("that was refused raises the head at once, and stays unsettled until that worked", async () => {
		const w = world();
		w.server.onCommit = () => {
			throw refusal(409, "protection_rows_changed", { reason: "stale" });
		};
		const stale = { ok: false, reason: "changed", detail: "stale" };
		expect(await w.off()).toEqual(stale);
		expect(w.calls).toContain("raise");
		expect(w.marker()).toBeNull();
		w.phone.raise = async () => false;
		expect(await w.off()).toEqual(stale);
		expect(w.marker()).toMatchObject({ flow: "off" });
	});
});

it("names the rows a commit was refused for, as the server did", async () => {
	const w = world();
	const rows = [{ table: "Expense", id: "e1" }];
	w.server.onCommit = () => {
		throw refusal(400, "bad_request", { reason: "rows_invalid", rows });
	};
	expect(await w.off()).toEqual({ ok: false, reason: "rows_invalid", rows });
});

describe("the tag says that this phone gave back every row of that head", () => {
	const refused = async (w: ReturnType<typeof world>, result: object) => {
		expect(await w.off()).toEqual({ ok: false, nothingSent: true, ...result });
		expect(w.calls).not.toContain("tag");
		expect(w.calls).not.toContain("commit");
	};

	it.each([
		["offline", { reason: "offline", detail: "offline" }],
		["locked", { reason: "failed", detail: "locked" }],
	])(
		"none when the phone could not pull up to the head: %s",
		async (status, result) => {
			const w = world();
			w.phone.sync = status;
			await refused(w, result);
		},
	);

	it("none with a change that a full account did not take, and says that", async () => {
		const w = world();
		w.phone.sync = "full";
		w.phone.unsent = 1;
		await refused(w, { reason: "unsent_changes" });
	});

	it("goes on from a full account when nothing waits: turning off is the way out", async () => {
		const w = world();
		w.phone.sync = "full";
		expect(await w.off()).toEqual({ ok: true });
	});

	it("none with a change that was not sent", async () => {
		const w = world();
		w.phone.unsent = 1;
		await refused(w, { reason: "unsent_changes" });
	});

	it.each([
		// A newer app may read it: an update, never giving it up.
		["unreadable", "app_update"],
		["altered", "sync_issues"],
		["older", "sync_issues"],
		["forked", "sync_issues"],
		["missing", "sync_issues"],
		["set_aside", "sync_issues"],
		["check_balance", "sync_issues"],
		["held", "sync_issues"],
		["refused", "sync_issues"],
		["withheld", "server_incomplete"],
	])("none with a record that is %s", async (kind, reason) => {
		const w = world();
		w.phone.unsent = kind === "refused" ? 1 : 0;
		w.phone.issues = [{ id: "i", kind }];
		await refused(w, { reason, detail: kind });
	});

	it("of several issues, says the one the person can settle here", async () => {
		const w = world();
		w.phone.issues = ["withheld", "unreadable", "altered"].map((kind) => ({
			id: kind,
			kind,
		}));
		await refused(w, { reason: "sync_issues", detail: "altered" });
		w.phone.issues.pop();
		await refused(w, { reason: "app_update", detail: "unreadable" });
	});

	it("a head of a vault that nothing proves leaves the way without the lost records open, whatever else there is to settle", async () => {
		const settles = { discarding: "takes_servers" };
		const row = { id: "r", kind: "missing", ...settles };
		const head = { id: "h", kind: "older", ...settles };
		const w = world();
		w.phone.issues = [row, { ...head, mayLeave: true }];
		await refused(w, {
			reason: "sync_issues",
			detail: "missing",
			without: true,
		});
		// Not where the records are proven, as in an older vault that is whole.
		w.phone.issues = [row, head];
		const { without } = (await w.off()) as { without?: true };
		expect(without).toBeUndefined();
		// Nor where an update of the app may still read something.
		w.phone.isAppCurrent = false;
		w.phone.issues = [
			{ ...head, mayLeave: true },
			{ id: "n", kind: "unreadable", why: "newer_app" } as never,
		];
		expect(await w.off()).not.toHaveProperty("without");
	});

	it("so does a record that is held back beside one the person can settle, and the mark alone is nothing to settle", async () => {
		const w = world();
		const row = { id: "r", kind: "set_aside", discarding: "takes_servers" };
		const held = { id: "h", kind: "withheld", discarding: "refused" };
		w.phone.issues = [row, { ...held, mayLeave: true }];
		await refused(w, {
			...{ reason: "sync_issues", detail: "set_aside" },
			without: true,
		});
		w.phone.issues = [{ id: "h", kind: "unproven", mayLeave: true }];
		expect(await w.off()).toEqual({ ok: true });
	});

	it("no row leaves the phone after a record was given up that nobody put back", async () => {
		const w = world();
		w.phone.owed = ["r1"];
		await refused(w, { reason: "records_lost", without: true });
		expect(w.progress.some((p) => p.step === "reading")).toBe(false);
	});

	it("no commit when the store makes no receipt", async () => {
		const w = world();
		w.phone.noReceipt = true;
		expect(await w.off()).toEqual({
			ok: false,
			nothingSent: true,
			reason: "changed",
		});
		expect(w.calls).not.toContain("commit");
		expect(w.server.staged).toEqual([]);
	});

	it("what is only news stands in nobody's way", async () => {
		const w = world();
		w.phone.issues = [
			{ id: "a", kind: "overwritten" },
			{ id: "b", kind: "dropped" },
		];
		expect(await w.off()).toEqual({ ok: true });
	});

	it.each([
		["another head", { version: HEAD + 1 }],
		["another head of the same version", { seal: "m" }],
		["other rows", { digest: "e" }],
	])(
		"none when the phone holds %s by the time the rows are staged",
		async (_what, now) => {
			const w = world();
			w.phone.moved = (look) => (look === 1 ? {} : now);
			await refused(w, { reason: "changed" });
		},
	);

	it("says that there is nothing to restore only when the vault holds nothing but the settings", async () => {
		const w = world();
		w.phone.rows = "settings";
		expect(await w.off()).toEqual({ ok: true });
		expect(w.calls).toContain("commit nothing");
	});
});

it.each([
	[409, "conflict", "wrong_state", { reason: "changed" }],
	// No server of ours says a number; whatever does is no reason.
	[409, "conflict", 5, { reason: "changed", detail: "conflict" }],
	[409, "conflict", "receipts_full", { reason: "too_many_switches" }],
	[409, "conflict", "rows_full", { reason: "failed" }],
	[
		409,
		"protection_rows_changed",
		"stale",
		{ reason: "changed", detail: "stale" },
	],
	[
		400,
		"bad_request",
		"nothing_staged",
		{ reason: "changed", detail: "nothing_staged" },
	],
	[
		400,
		"bad_request",
		"receipt_mismatch",
		{ reason: "changed", detail: "receipt_mismatch" },
	],
	[400, "bad_request", "rows_invalid", { reason: "rows_invalid" }],
	[409, "conflict", "shared_budget", { reason: "shared_budget" }],
	[409, "conflict", "import_waiting", { reason: "import_waiting" }],
	[
		409,
		"recovery_unavailable",
		"recovery_missing",
		{ reason: "no_recovery_key" },
	],
	[400, "wrong_password", undefined, { reason: "password" }],
	[
		409,
		"conflict",
		"a_new_reason",
		{ reason: "failed", detail: "a_new_reason" },
	],
])("a commit refused with %s %s %s", async (status, code, reason, result) => {
	const w = world();
	w.server.onCommit = () => {
		throw refusal(status, code, { reason });
	};
	expect(await w.off()).toEqual({ ok: false, ...result });
});

describe("rows that were staged", () => {
	it("are remembered until the server said they are gone, when the connection was lost in between", async () => {
		const w = world();
		let isCut = false;
		w.server.isCut = () => {
			// The first page got there.
			if (w.server.staged.length > 0) isCut = true;
			return isCut;
		};
		expect(await w.off()).toEqual({
			ok: false,
			nothingSent: true,
			reason: "offline",
		});
		expect(w.server.staged.length).toBeGreaterThan(0);
		// The run is over: nothing is offered again, but the rows are not forgotten.
		expect(w.marker()).toBeNull();
		expect(w.mayBeStaged()).toBe(true);
		await w.clean();
		expect(w.mayBeStaged()).toBe(true);

		w.server.isCut = undefined;
		await w.clean();
		expect(w.server.staged).toEqual([]);
		expect(w.mayBeStaged()).toBe(false);
		// And asked about no more.
		w.calls.length = 0;
		await w.clean();
		expect(w.calls).toEqual([]);
	});

	it("a drop that is slow never forgets the rows a newer turn-off staged meanwhile", async () => {
		const w = world();
		const cutAfterOnePage = () => {
			let isCut = false;
			w.server.isCut = () => {
				if (w.server.staged.length > 0) isCut = true;
				return isCut;
			};
		};
		cutAfterOnePage();
		await w.off();
		w.server.isCut = undefined;
		w.server.onDrop = async () => {
			w.server.onDrop = undefined;
			// The server did this one; its answer takes longer than the next turn-off.
			w.server.staged.length = 0;
			cutAfterOnePage();
			expect(await w.off()).toMatchObject({ reason: "offline" });
			const [...left] = w.server.staged;
			expect(left.length).toBeGreaterThan(0);
			w.server.isCut = undefined;
			queueMicrotask(() => w.server.staged.push(...left));
		};
		await w.clean();
		expect(w.mayBeStaged()).toBe(true);
		await w.clean();
		expect(w.server.staged).toEqual([]);
		expect(w.mayBeStaged()).toBe(false);
	});

	it("stay while a commit over them may still be at work, and go once it is settled", async () => {
		const w = world();
		w.server.onCommit = () => {
			w.server.state = null;
			throw LOST;
		};
		await w.off();
		w.calls.length = 0;
		await w.clean();
		expect(w.calls).toEqual([]);
		w.server.state = "ON";
		expect(await w.settle()).toBe("on");
		expect(w.server.staged).toEqual([]);
		expect(w.mayBeStaged()).toBe(false);
	});
});

it("a turn-on that ended well leaves nothing to settle before a turn-off", async () => {
	const w = world();
	w.leave({ flow: "on", sent: "key" });
	expect(await w.off()).toEqual({ ok: true });
	expect(w.calls).not.toContain("raise");
});

it("a sync that says offline while the server answers is tried again; one without a server is not", async () => {
	const w = world();
	w.phone.sync = "offline";
	const slept = w.slept.length;
	expect(await w.off()).toMatchObject({ ok: false, reason: "offline" });
	expect(w.slept.length).toBeGreaterThan(slept);

	// The connection goes with the sync itself.
	Object.defineProperty(w.phone, "sync", {
		get() {
			w.server.state = null;
			return "offline";
		},
	});
	const before = w.slept.length;
	expect(await w.off()).toMatchObject({ ok: false, reason: "offline" });
	expect(w.slept).toHaveLength(before);
});

describe("a commit nobody can say the end of", () => {
	async function inDoubt() {
		const w = world();
		w.server.onCommit = () => {
			w.server.state = null;
			throw LOST;
		};
		await w.off();
		w.server.onCommit = undefined;
		w.server.state = "ON";
		w.calls.length = 0;
		return w;
	}

	it("is settled before another one starts, and stays noted while that is not possible", async () => {
		const w = await inDoubt();
		const first = w.marker();
		w.phone.raise = async () => false;
		expect(await w.off()).toEqual({ ok: false, reason: "offline" });
		expect(w.marker()).toEqual(first);
		expect(w.calls).not.toContain("tag");

		w.phone.raise = async () => true;
		w.calls.length = 0;
		expect(await w.off()).toEqual({ ok: true });
		expect(w.calls.indexOf("raise")).toBeLessThan(w.calls.indexOf("tag"));
	});

	it.each([
		["withheld", "server_incomplete"],
		["altered", "sync_issues"],
	] as const)(
		"over a vault with a broken head (%s) says what is wrong, not that nobody answered",
		async (kind, reason) => {
			const w = await inDoubt();
			const first = w.marker();
			w.phone.raise = async () => false;
			w.phone.issues = [{ kind }] as never;
			expect(await w.off()).toEqual({ ok: false, reason, detail: kind });
			expect(w.marker()).toEqual(first);
			// With no answer that is what is said, whatever is listed.
			w.server.state = null;
			expect(await w.off()).toMatchObject({ reason: "offline" });
		},
	);

	it("that did happen ends the second one, with nothing staged again, and only with the password", async () => {
		const w = await inDoubt();
		w.server.state = "OFF";
		w.phone.fits = true;
		expect(await w.off({ authKey: null })).toEqual({
			ok: false,
			reason: "password",
		});
		expect(w.marker()?.sent).toBeDefined();
		expect(await w.off()).toEqual({ ok: true });
		expect(w.calls).not.toContain("tag");
	});

	it("follows the vault of a later period only when this one is proven to be over", async () => {
		const w = await inDoubt();
		w.phone.raise = async () => false;
		expect(await w.settle()).toBeNull();
		w.phone.isOver = true;
		expect(await w.settle()).toBe("on");
		expect(w.calls).toContain("start over");
	});
});

it("sends large rows back in smaller pages, and one that is larger than a page alone", async () => {
	// 600 rows of 60 KB: 250 of them are 15 MB, more than the server takes.
	const w = world();
	w.phone.filling = "x".repeat(60_000);
	expect(await w.off()).toEqual({ ok: true });
	expect(w.server.staged).toHaveLength(ROWS);
	expect(w.server.largest).toBeLessThan(9_000_000);
	const large = world();
	large.phone.rows = "settings";
	large.phone.filling = "x".repeat(8_000_001);
	expect(await large.off()).toEqual({ ok: true });
	expect(large.server.staged).toHaveLength(1);
});

describe("whether a commit may have left the phone", () => {
	const lost = { ok: false, reason: "offline" };
	const nothingSent = { ...lost, nothingSent: true };

	it("none has when the server never answered, or was lost before the commit", async () => {
		const w = world();
		w.server.state = null;
		expect(await w.off()).toEqual(nothingSent);

		const later = world();
		later.server.isCut = () => true;
		expect(await later.off()).toEqual(nothingSent);
		expect(later.calls).not.toContain("commit");
	});

	it("says nothing of it once one was sent, answered or not", async () => {
		const w = world();
		w.server.onCommit = () => {
			w.server.state = null;
			throw LOST;
		};
		expect(await w.off()).toEqual(lost);

		const refused = world();
		refused.server.onCommit = () => {
			throw refusal(409, "conflict");
		};
		expect(await refused.off()).toEqual({
			ok: false,
			reason: "changed",
			detail: "conflict",
		});
	});

	it("nor when the marker of an earlier run says one was, at every run until that is settled", async () => {
		const w = world();
		const sent = { flow: "off", sent: "key" } as const;
		// As an older app left it.
		const older = { ...sent, head: HEAD };
		w.leave(older);
		// Without the lost records nothing settles it first (handBack).
		const off = () => w.without();
		w.phone.raise = async () => false;
		w.server.isCut = () => true;
		expect(await off()).toEqual(lost);
		expect(w.marker()).toEqual(sent);
		// Stopped for another reason, with a head that could not be raised.
		w.server.isCut = undefined;
		w.phone.noReceipt = true;
		expect(await off()).toEqual({ ok: false, reason: "changed" });
		expect(w.marker()).toEqual(sent);
		w.server.state = null;
		expect(await off()).toEqual(lost);

		// The raised head is the proof: from here on nothing is in doubt.
		w.server.state = "ON";
		w.phone.raise = async () => true;
		expect(await off()).toEqual({ ok: false, reason: "changed" });
		expect(w.marker()).toBeNull();
		w.server.state = null;
		expect(await off()).toEqual(nothingSent);
	});

	it("nor after a turn-on whose marker is still there", async () => {
		const w = world();
		w.leave({ flow: "on", sent: "key" });
		w.server.isCut = () => true;
		expect(await w.off()).toEqual(lost);
	});

	it("nor when the marker of an earlier run could not be read", async () => {
		const w = world();
		w.server.isCut = () => true;
		let reads = 0;
		const marker = {
			// The first look is for a turn-off in doubt, the second is the run's own.
			get: async () => {
				if (++reads === 2) throw new TypeError("no store");
				return null;
			},
			set: async () => undefined,
		};
		expect(await w.off({ marker })).toEqual(lost);
	});

	it("nor when the server said it is off already and was lost before it proved that", async () => {
		const w = world();
		w.server.state = "OFF";
		w.server.onState = () => {
			throw LOST;
		};
		expect(await w.off()).toEqual(lost);
	});
});
