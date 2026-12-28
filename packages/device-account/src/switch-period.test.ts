import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Marker } from "./durable-part";
import { type OnParts, settleOn, turnOn } from "./switch";

// The period of a turn-on (device-sync's uploadAll): which one each run seals
// under. The upload itself is a stand-in, as the app has to stop inside it.

const uploads: { period?: string; kept: Marker | null }[] = [];
/** The periods this phone keeps as begun. */
const began: object[] = [];
let onBegin = async () => {};
/** The versions a head was moved away from. */
const moved: unknown[] = [];
let onMove = async () => {};
/** The account's key set on the server, by its salt; null is none. */
let salt: string | null = "salt1";
let hasKeys = true;
const ACTIONS = {};
let marker: Marker | null = null;
let onUpload: () => Promise<unknown>;
let isForeign: () => boolean = () => false;
vi.mock("@retrospend/device-sync", () => ({
	newPeriod: (p: { randomBytes(n: number): Uint8Array }) =>
		`period${p.randomBytes(1)[0]}`,
	uploadAll: async (_host: unknown, _rows: unknown, options: object) => {
		uploads.push({ ...options, kept: marker });
		return onUpload();
	},
	moveHead: async (_host: unknown, from: unknown) => {
		moved.push(from);
		await onMove();
	},
	beginPeriod: async (_host: unknown, actions: unknown, of: object) => {
		began.push({ actions, ...of });
		await onBegin();
	},
}));
// Nothing to compare: what the reads answer has tests of its own.
vi.mock("./reads", () => ({ personalReads: () => [] }));

const LOST = new TypeError("Network request failed");
const COPY = { head: { id: "h", version: 1 }, digest: "d", store: {} };
let made = 0;
/** Each commit has a key of its own. */
let keys = 0;
let commit: () => Promise<unknown>;
/** What the server says the account is; null is no answer. */
let state: "ON" | "OFF" | null = "OFF";
const parts = () => {
	const api = {
		platform: {
			me: async () => {
				if (state === null) throw LOST;
				return { protection: state };
			},
		},
		protection: {
			keys: async () => {
				if (state === null) throw LOST;
				if (salt === null)
					throw Object.assign(new Error("x"), {
						status: 404,
						code: "not_found",
					});
				return { kdf: { salt } };
			},
			exportRows: async () => ({ rows: [], nextCursor: null }),
			turnOn: () => commit(),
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
			keys: () => (hasKeys ? {} : null),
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
const settle = () => settleOn(parts());
beforeEach(() => {
	uploads.length = 0;
	marker = null;
	keys = 0;
	isForeign = () => false;
	state = "OFF";
	began.length = 0;
	moved.length = 0;
	onMove = async () => {};
	salt = "salt1";
	hasKeys = true;
	onBegin = async () => {};
});

it("is kept before anything is sealed, and a run the app stopped in goes on in it", async () => {
	// The app is killed inside the first upload: that run never ends.
	const reached = new Promise<void>((there) => {
		onUpload = () => {
			there();
			return new Promise(() => undefined);
		};
	});
	void run();
	await reached;
	const [first] = uploads;
	expect(first?.period).toMatch(/^period/);
	expect(first?.kept).toEqual({ flow: "on", period: first?.period });

	onUpload = async () => {
		throw LOST;
	};
	expect(await run()).toMatchObject({ reason: "offline" });
	expect(uploads[1]?.period).toBe(first?.period);
});

it("is not used again once a commit was sent: it may have ended since", async () => {
	onUpload = async () => COPY;
	commit = async () => {
		throw LOST;
	};
	expect(await run()).toMatchObject({ reason: "offline" });
	expect(marker).toEqual({
		flow: "on",
		sent: "key1",
		head: 1,
		salt: "salt1",
	});
	await run();
	expect(uploads[1]?.period).not.toBe(uploads[0]?.period);
});

it("nothing is uploaded with keys this phone did not make, also when they came in after the start", async () => {
	onUpload = async () => COPY;
	isForeign = () => true;
	expect(await run()).toEqual({
		ok: false,
		nothingSent: true,
		reason: "foreign_keys",
	});
	let asked = 0;
	isForeign = () => asked++ > 0;
	expect(await run()).toEqual({
		ok: false,
		nothingSent: true,
		reason: "foreign_keys",
	});
	expect(uploads).toEqual([]);
});

it("begins on this phone with the answer to the commit, not with the first head the server gives", async () => {
	onUpload = async () => COPY;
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
	onUpload = async () => COPY;
	commit = async () => {
		throw LOST;
	};
	await run();
	commit = async () => {
		throw Object.assign(new Error("x"), {
			status: 400,
			code: "wrong_password",
		});
	};
	await run();
	expect(began).toEqual([]);
});

describe("a turn-on that was sent and never answered", () => {
	const SENT = { flow: "on", sent: "key1", head: 1, salt: "salt1" };
	const refuse = async () => {
		throw Object.assign(new Error("x"), {
			status: 400,
			code: "wrong_password",
		});
	};
	const copyAt = (version: number) => async () => ({
		...COPY,
		head: { id: "h", version },
	});
	beforeEach(async () => {
		onUpload = copyAt(1);
		commit = async () => {
			throw LOST;
		};
		expect(await run()).toEqual({ ok: false, reason: "offline" });
		expect(marker).toEqual(SENT);
		commit = refuse;
	});

	it("stays noted when a later run hears OFF and ends early, so no run after it says that nothing was sent", async () => {
		onUpload = async () => {
			throw LOST;
		};
		expect(await run()).toEqual({ ok: false, reason: "offline" });
		expect(marker).toEqual(SENT);
		// One that ends for another reason settles it no more than that.
		onUpload = async () => {
			throw new Error("x");
		};
		expect(await run()).toMatchObject({ reason: "failed" });
		expect(marker).toEqual(SENT);

		state = null;
		expect(await run()).toEqual({ ok: false, reason: "offline" });
	});

	it.each([
		["newer", 5, 6],
		["of a vault that was made since", 5, 2],
	])(
		"is settled once the head is %s and the server says OFF after that",
		async (_, was, now) => {
			marker = { flow: "on", sent: "key1", head: was };
			onUpload = copyAt(now);
			let atCommit: Marker | null = null;
			commit = async () => {
				atCommit = marker;
				return refuse();
			};
			expect(await run()).toMatchObject({ reason: "password" });
			expect(atCommit).toEqual({ ...SENT, sent: "key2", head: now });
			expect(marker).toBeNull();
		},
	);

	it("is not settled by the head it named itself, and no second one goes out", async () => {
		const second = vi.fn(refuse);
		commit = second;
		onUpload = copyAt(1);
		expect(await run()).toEqual({ ok: false, reason: "changed" });
		expect(second).not.toHaveBeenCalled();
		expect(marker).toEqual(SENT);
	});

	it.each([
		["password", "wrong_password"],
		["changed", "stale"],
	])(
		"is not settled by the refusal of a second try: the first may still land",
		async (reason, code) => {
			marker = null;
			let tries = 0;
			commit = async () => {
				if (++tries === 1) throw LOST;
				throw Object.assign(new Error("x"), { status: 400, code });
			};
			expect(await run()).toMatchObject({ ok: false, reason });
			// Nor does this run send another commit over the same head.
			expect(tries).toBe(2);
			expect(marker).toEqual({ ...SENT, sent: "key2" });
			state = null;
			expect(await run()).toEqual({ ok: false, reason: "offline" });
		},
	);

	it("is not settled when the server says nothing after the upload", async () => {
		const second = vi.fn(refuse);
		commit = second;
		onUpload = async () => {
			state = null;
			return copyAt(2)();
		};
		expect(await run()).toEqual({ ok: false, reason: "offline" });
		expect(second).not.toHaveBeenCalled();
		expect(marker).toEqual(SENT);
	});

	it("that landed during a later run ends that one well, with no second commit", async () => {
		const second = vi.fn(refuse);
		commit = second;
		onUpload = async () => {
			state = "ON";
			return copyAt(2)();
		};
		expect(await run()).toEqual({ ok: true });
		expect(second).not.toHaveBeenCalled();
	});

	it("does not hold up a run with a new key set whose head has the same number", async () => {
		salt = "salt2";
		onUpload = copyAt(1);
		commit = async () => ({});
		expect(await run()).toEqual({ ok: true });
	});

	describe("settled without turning anything on", () => {
		it("by a head that is moved from the version it named, and OFF after that", async () => {
			expect(await settle()).toBe("settled");
			expect(moved).toEqual([1]);
			expect(marker).toBeNull();
			expect(uploads).toHaveLength(1);
			// With nothing left there is nothing to do.
			expect(await settle()).toBe("settled");
			expect(moved).toEqual([1]);
		});

		it.each([
			["the key set is gone", null],
			["another one took its place", "salt2"],
		])("without the keys, and with no write, when %s", async (_, now) => {
			salt = now;
			hasKeys = false;
			expect(await settle()).toBe("settled");
			expect(moved).toEqual([]);
			expect(marker).toBeNull();
		});

		it("not without the keys while the set is the same, or the marker names none", async () => {
			hasKeys = false;
			expect(await settle()).toBe("password");
			expect(marker).toEqual(SENT);
			salt = "salt2";
			marker = { flow: "on", sent: "key1", head: 1 };
			expect(await settle()).toBe("password");
			expect(marker).not.toBeNull();
			// No set at all is proof for any of them.
			salt = null;
			expect(await settle()).toBe("settled");
		});

		it("not while the head could not be moved", async () => {
			for (const [error, end] of [
				[LOST, "retry"],
				[Object.assign(new Error("x"), { status: 503 }), "retry"],
				[new Error("The head cannot be read"), "password"],
			] as const) {
				onMove = async () => {
					throw error;
				};
				expect(await settle()).toBe(end);
				expect(marker).toEqual(SENT);
			}
		});

		it("not with no word from the server, before or after", async () => {
			onMove = async () => {
				state = null;
			};
			expect(await settle()).toBe("retry");
			expect(marker).toEqual(SENT);
			expect(await settle()).toBe("retry");
			expect(moved).toEqual([1]);
		});

		it("and keeps the marker for the phone to follow when it did happen", async () => {
			onMove = async () => {
				state = "ON";
			};
			expect(await settle()).toBe("settled");
			expect(marker).toEqual(SENT);
			expect(await settle()).toBe("settled");
			expect(moved).toEqual([1]);
		});
	});
});
