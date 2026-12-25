import { beforeEach, expect, it, vi } from "vitest";
import type { Marker } from "./durable-part";
import { type OnParts, turnOn } from "./switch";

// The period of a turn-on (device-sync's uploadAll): which one each run seals
// under. The upload itself is a stand-in, as the app has to stop inside it.

const uploads: { period?: string; kept: Marker | null }[] = [];
let marker: Marker | null = null;
let onUpload: () => Promise<unknown>;
vi.mock("@retrospend/device-sync", () => ({
	newPeriod: (p: { randomBytes(n: number): Uint8Array }) =>
		`period${p.randomBytes(1)[0]}`,
	uploadAll: async (_host: unknown, _rows: unknown, options: object) => {
		uploads.push({ ...options, kept: marker });
		return onUpload();
	},
}));

const LOST = new TypeError("Network request failed");
/** What was sealed, and answers every read as the server does. */
const COPY = {
	head: { id: "h", version: 1 },
	digest: "d",
	store: { read: async () => ({ ok: false, error: { code: "none" } }) },
};
let made = 0;
let commit: () => Promise<unknown>;
const run = () => {
	const refuse = async () => {
		throw Object.assign(new Error("none"), { status: 404, code: "none" });
	};
	const group = new Proxy({}, { get: () => refuse });
	const known: Record<string, unknown> = {
		platform: { me: async () => ({ protection: "OFF" }) },
		protection: {
			exportRows: async () => ({ rows: [], nextCursor: null }),
			turnOn: () => commit(),
		},
	};
	return turnOn({
		api: new Proxy({}, { get: (_, name) => known[String(name)] ?? group }),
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
