import { beforeEach, expect, it, vi } from "vitest";
import type { Marker } from "./durable-part";
import { type OnParts, turnOn } from "./switch";

// The period of a turn-on (device-sync's uploadAll): which one each run seals
// under. The upload itself is a stand-in, as the app has to stop inside it.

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
	uploadAll: async (_host: unknown, _rows: unknown, options: object) => {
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
const COPY = { head: { id: "h", version: 1 }, digest: "d", store: {} };
let made = 0;
let commit: () => Promise<unknown>;
const run = () => {
	const api = {
		platform: { me: async () => ({ protection: "OFF" }) },
		protection: {
			exportRows: async () => ({ rows: [], nextCursor: null }),
			turnOn: () => commit(),
		},
	};
	return turnOn({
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
		newKey: () => "key",
		onProgress: () => undefined,
		signal: new AbortController().signal,
	} as unknown as OnParts);
};
beforeEach(() => {
	uploads.length = 0;
	marker = null;
	isForeign = () => false;
	began.length = 0;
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
	expect(marker).toEqual({ flow: "on", sent: "key" });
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
