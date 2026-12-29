import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Marker } from "./durable-part";
import { type OnParts, settleOn, turnOn } from "./switch";

// What a turn-on does with the vault an earlier try left, and with a commit that
// got no answer. The upload is a stand-in, as the app has to stop inside it; like
// the real one (device-sync, upload.ts) it empties the vault first.

const uploads: { period?: string; kept: Marker | null }[] = [];
/** The periods this phone keeps as begun. */
const began: object[] = [];
let onBegin = async () => {};
const ACTIONS = {};
let marker: Marker | null = null;
let onUpload: () => Promise<unknown>;
let isForeign: () => boolean = () => false;
vi.mock("@retrospend/device-sync", () => ({
	newPeriod: (p: { randomBytes(n: number): Uint8Array }) =>
		`period${p.randomBytes(1)[0]}`,
	uploadAll: async (
		host: { vault: { empty(): Promise<unknown> } },
		_rows: unknown,
		options: object,
	) => {
		await host.vault.empty();
		uploads.push({ ...options, kept: marker });
		return onUpload();
	},
	beginPeriod: async (_host: unknown, actions: unknown, of: object) => {
		began.push({ actions, ...of });
		await onBegin();
	},
}));
// Nothing to compare: what the reads answer has tests of its own.
vi.mock("./reads", () => ({ personalReads: () => [] }));

const LOST = new TypeError("Network request failed");
const refusal = (status: number, code: string, data?: object) =>
	Object.assign(new Error(code), { status, code, data });
const COPY = {
	head: { id: "h", version: 1, seal: "n" },
	digest: "d",
	store: {},
};
let made = 0;
/** Each commit has a key of its own, and each emptying. */
let keys = 0;
let commit: () => Promise<unknown>;
/** The key of each commit that was sent. */
const commits: string[] = [];
/** The key of each call to empty the vault, and what the server answers it. */
const empties: string[] = [];
let onEmpty: () => Promise<unknown>;
/** What the server says the account is; null is no answer. */
let state: "ON" | "OFF" | null = "OFF";
const emptied = async () => {
	if (state === null) throw LOST;
	if (state === "ON") throw refusal(409, "conflict", { reason: "wrong_state" });
	return { removed: 1 };
};
type Options = { context: { idempotencyKey: string } };
const parts = () => {
	const api = {
		platform: {
			me: async () => {
				if (state === null) throw LOST;
				return { protection: state };
			},
		},
		protection: {
			exportRows: async () => ({ rows: [], nextCursor: null }),
			turnOn: (_body: unknown, { context }: Options) => {
				commits.push(context.idempotencyKey);
				return commit();
			},
		},
		vault: {
			empty: (_input: undefined, { context }: Options) => {
				empties.push(context.idempotencyKey);
				return onEmpty();
			},
		},
	};
	return {
		api,
		timed: {
			short: (call: (o: object) => unknown) => call({}),
			long: (call: (o: object) => unknown) => call({}),
		},
		host: {
			crypto: { randomBytes: () => new Uint8Array([++made]) },
			keys: () => ({}),
			rows: { shared: async () => [] },
			vault: {},
			savedZone: () => "UTC",
			timeZone: () => "UTC",
			now: () => Date.parse("2026-12-24T12:00:00.000Z"),
			sleep: async () => undefined,
			warn: () => undefined,
		},
		authKey: "k",
		unsent: async () => 0,
		phoneZone: () => "UTC",
		holdsForeignKeys: () => isForeign(),
		actions: ACTIONS,
		marker: {
			get: async () => marker,
			set: async (next: Marker | null) => {
				marker = next;
			},
		},
		newKey: () => `key${++keys}`,
		onProgress: () => undefined,
		signal: new AbortController().signal,
	} as unknown as OnParts;
};
const run = () => turnOn(parts());
/** With no more than the app gives it: no host, so no keys. */
const settle = () => {
	const { api, timed, marker, newKey } = parts();
	return settleOn({ api, timed, marker, newKey });
};
beforeEach(() => {
	uploads.length = 0;
	marker = null;
	keys = 0;
	isForeign = () => false;
	state = "OFF";
	began.length = 0;
	commits.length = 0;
	empties.length = 0;
	onEmpty = emptied;
	onUpload = async () => COPY;
	onBegin = async () => {};
});

it("each try has a period of its own, and one the app stopped in leaves none to go on in", async () => {
	// The app is killed inside the first upload: that run never ends.
	const reached = new Promise<void>((there) => {
		onUpload = () => {
			there();
			return new Promise(() => undefined);
		};
	});
	void run();
	await reached;
	expect(marker).toEqual({ flow: "on" });

	onUpload = async () => COPY;
	let tries = 0;
	commit = async () => {
		if (++tries < 3)
			throw refusal(409, "protection_rows_changed", { reason: "stale" });
	};
	expect(await run()).toEqual({ ok: true });
	const periods = uploads.map(({ period }) => period);
	expect(periods).toHaveLength(4);
	expect(new Set(periods).size).toBe(4);
	for (const period of periods) expect(period).toMatch(/^period/);
	expect(empties).toHaveLength(4);
	expect(began).toMatchObject([{ period: periods[3] }]);
});

it("a vault that somebody empties under each try ends as changed after three, with nothing in doubt", async () => {
	onUpload = async () => {
		throw Object.assign(new Error("x"), { code: "conflict" });
	};
	expect(await run()).toEqual({
		...{ ok: false, reason: "changed", detail: "conflict" },
		nothingSent: true,
	});
	expect(empties).toHaveLength(3);
	expect(commits).toEqual([]);
	expect(marker).toBeNull();
});

it("a session that ended may have been by another phone's switch, so nobody says that protection is as it was", async () => {
	onUpload = async () => {
		throw refusal(401, "unauthenticated");
	};
	const result = { ok: false, reason: "failed", detail: "unauthenticated" };
	expect(await run()).toEqual(result);
	// A refusal that ends no session leaves it certain.
	onUpload = async () => {
		throw refusal(400, "bad_request");
	};
	expect(await run()).toMatchObject({ nothingSent: true });
});

it("nothing is uploaded with keys this phone did not make, also when they came in after the start", async () => {
	isForeign = () => true;
	const stopped = { ok: false, nothingSent: true, reason: "foreign_keys" };
	expect(await run()).toEqual(stopped);
	let asked = 0;
	isForeign = () => asked++ > 0;
	expect(await run()).toEqual(stopped);
	expect(uploads).toEqual([]);
	expect(empties).toEqual([]);
});

it("begins on this phone with the answer to the commit, not with the first head the server gives", async () => {
	commit = async () => ({});
	expect(await run()).toEqual({ ok: true });
	expect(began).toEqual([
		{ actions: ACTIONS, head: COPY.head, period: uploads[0]?.period },
	]);
	// The app clears it once it has followed.
	marker = null;
	// Protection is on whether or not the phone could write that down.
	onBegin = async () => {
		throw new Error("full");
	};
	expect(await run()).toEqual({ ok: true });
});

it("does not begin with a commit that was refused or never answered", async () => {
	commit = async () => {
		throw LOST;
	};
	await run();
	commit = async () => {
		throw refusal(400, "wrong_password");
	};
	await run();
	expect(began).toEqual([]);
});

/** What the server, or whatever stands in front of it, may answer an emptying with that says nothing of the vault. */
const NO_PROOF = [
	["no answer", LOST, "offline"],
	["a server that is busy", refusal(503, "busy"), "offline"],
	["an error of the server", refusal(500, "internal"), "offline"],
	["too much asked at once", refusal(429, "rate_limited"), "offline"],
	[
		"one under this key at work",
		refusal(409, "idempotency_in_progress"),
		"offline",
	],
	["a session that ended", refusal(401, "unauthenticated"), "failed"],
	["a scope it lacks", refusal(403, "missing_scope"), "failed"],
	["a server without the route", refusal(404, "not_found"), "failed"],
	["another conflict", refusal(409, "conflict"), "changed"],
] as const;

describe("a turn-on that was sent and never answered", () => {
	const refuse = async () => {
		throw refusal(400, "wrong_password");
	};
	/** What an app before this one left, with what it proved the end by. */
	const OLDER = { flow: "on", sent: "k", head: 1, salt: "s", period: "p" };
	let SENT: Marker;
	beforeEach(async () => {
		commit = async () => {
			throw LOST;
		};
		expect(await run()).toEqual({ ok: false, reason: "offline" });
		SENT = { flow: "on", sent: commits[0] as string };
		expect(marker).toEqual(SENT);
		// It asked again under the same key.
		expect(new Set(commits).size).toBe(1);
		for (const list of [uploads, commits, empties]) list.length = 0;
		commit = refuse;
	});

	it.each(NO_PROOF)(
		"stays noted, and nothing goes over it, while emptying the vault gets %s",
		async (_, error, reason) => {
			onEmpty = async () => {
				throw error;
			};
			const result = await run();
			expect(result).toMatchObject({ ok: false, reason });
			expect(result).not.toHaveProperty("nothingSent");
			expect(empties.length).toBeGreaterThan(0);
			expect(uploads).toEqual([]);
			expect(commits).toEqual([]);
			expect(marker).toEqual(SENT);
		},
	);

	it("stays noted when a later run ends before it emptied the vault", async () => {
		isForeign = () => true;
		expect(await run()).toMatchObject({ reason: "foreign_keys" });
		expect(marker).toEqual(SENT);
		state = null;
		expect(await run()).toEqual({ ok: false, reason: "offline" });
		expect(marker).toEqual(SENT);
	});

	it("is settled once the vault is empty: that is stored before the first upload, and however the run ends, nothing is in doubt", async () => {
		onUpload = async () => {
			throw LOST;
		};
		expect(await run()).toEqual({ ok: false, reason: "offline" });
		expect(uploads).toMatchObject([{ kept: { flow: "on" } }]);
		expect(uploads[0]?.kept).not.toHaveProperty("sent");
		expect(marker).toBeNull();
	});

	it("is settled for a commit after it too: one that is refused leaves nothing in doubt", async () => {
		expect(await run()).toMatchObject({ reason: "password" });
		expect(commits).toHaveLength(1);
		expect(marker).toBeNull();
	});

	it("stays noted when the phone can't write down that a later run began", async () => {
		const mine = parts();
		const { set } = mine.marker;
		let writes = 0;
		mine.marker.set = async (next) => {
			if (++writes === 1) throw new Error("disk full");
			return set(next);
		};
		expect(await turnOn(mine)).toMatchObject({ reason: "failed" });
		expect(empties).toEqual([]);
		expect(marker).toEqual(SENT);
	});

	it("that landed ends a later run well: nothing is uploaded, no second commit goes out, and the marker waits for the phone to follow", async () => {
		onEmpty = async () => {
			state = "ON";
			return emptied();
		};
		expect(await run()).toEqual({ ok: true });
		expect(uploads).toEqual([]);
		expect(commits).toEqual([]);
		expect(marker).toEqual(SENT);
	});

	it("is not settled by a server that says ON to one question and OFF to the next", async () => {
		onEmpty = async () => {
			throw refusal(409, "conflict", { reason: "wrong_state" });
		};
		expect(await run()).toEqual({ ok: false, reason: "changed" });
		expect(marker).toEqual(SENT);
	});

	it("is not settled by the refusal of a second try: the first may still land", async () => {
		let tries = 0;
		commit = async () => {
			if (++tries === 1) throw LOST;
			return refuse();
		};
		expect(await run()).toEqual({ ok: false, reason: "password" });
		expect(tries).toBe(2);
		expect(marker).toEqual({ flow: "on", sent: commits[0] });
		state = null;
		expect(await run()).toEqual({ ok: false, reason: "offline" });
	});

	it("whose second try found other rows goes on in an emptied vault, under another key", async () => {
		let tries = 0;
		commit = async () => {
			if (++tries === 1) throw LOST;
			if (tries === 2)
				throw refusal(409, "protection_rows_changed", { reason: "stale" });
		};
		expect(await run()).toEqual({ ok: true });
		expect(uploads.map(({ kept }) => kept)).toEqual([
			{ flow: "on" },
			{ flow: "on" },
		]);
		expect(new Set(commits).size).toBe(2);
	});

	it("each emptying has a key of its own, also one that is asked again: the server repeats what it said to a key it knows", async () => {
		let calls = 0;
		onEmpty = async () => {
			if (++calls === 1) throw refusal(429, "rate_limited", { retryAfter: 1 });
			return emptied();
		};
		let tries = 0;
		commit = async () => {
			if (++tries < 3)
				throw refusal(409, "protection_rows_changed", { reason: "stale" });
		};
		expect(await run()).toEqual({ ok: true });
		expect(empties).toHaveLength(4);
		expect(new Set([...empties, ...commits]).size).toBe(7);
	});

	it("noted by an older app is settled like any other", async () => {
		marker = OLDER as Marker;
		onUpload = async () => {
			throw LOST;
		};
		onEmpty = async () => {
			throw LOST;
		};
		expect(await run()).toEqual({ ok: false, reason: "offline" });
		expect(marker).toEqual({ flow: "on", sent: "k" });
		marker = OLDER as Marker;
		expect(await settle()).toBe("retry");
		expect(marker).toEqual(OLDER);
		onEmpty = emptied;
		expect(await settle()).toBe("settled");
		expect(marker).toBeNull();
	});

	describe("settled without turning anything on, and without keys", () => {
		it("by an emptied vault, and OFF after that", async () => {
			expect(await settle()).toBe("settled");
			expect(marker).toBeNull();
			expect(empties).toHaveLength(1);
			expect(uploads).toEqual([]);
			// With nothing left there is nothing to do.
			expect(await settle()).toBe("settled");
			expect(empties).toHaveLength(1);
		});

		it.each(NO_PROOF)("not by %s", async (_, error) => {
			onEmpty = async () => {
				throw error;
			};
			expect(await settle()).toBe("retry");
			expect(marker).toEqual(SENT);
		});

		it("not with no word from the server after it", async () => {
			onEmpty = async () => {
				state = null;
				return { removed: 1 };
			};
			expect(await settle()).toBe("retry");
			expect(marker).toEqual(SENT);
		});

		it.each([
			["it landed before", emptied],
			["another phone did it since", async () => ({ removed: 1 })],
		])(
			"and keeps the marker for the phone to follow when protection is on: %s",
			async (_, answer) => {
				state = "ON";
				onEmpty = answer;
				expect(await settle()).toBe("settled");
				expect(marker).toEqual(SENT);
			},
		);

		it("leaves the vault alone when it is a turn-off that got no answer, or a turn-on that was never sent", async () => {
			for (const other of [
				{ flow: "off", sent: "k" },
				{ flow: "on" },
			] as const) {
				marker = other;
				expect(await settle()).toBe("settled");
				expect(marker).toEqual(other);
			}
			expect(empties).toEqual([]);
		});
	});
});
