import type { PasswordUnlock } from "@retrospend/crypto/client";
import { createElement } from "react";
import { createReadCache } from "@/data/cache";
import { engineScope } from "@/data/engine-db/names";
import { accountScope } from "@/data/scope";
import { createMemoryStore } from "@/data/store";
import { protectionRun } from "@/features/settings/protection/run";
import { pushScope } from "@/push/enabled";
import { SessionProvider, type SessionState, useSession } from "./session";
import { tokenKey } from "./token-store";

// The cold start: what the session says on each render while the saved
// server and the keystore are read and /me is checked. Sign-in must never be
// shown on the way to Home.

const renderer = require("react-test-renderer");
const { act, create } = renderer;

const BASE = "https://srv.example";
const me = { id: "u1", name: "Ana" };

const mockStore = createMemoryStore();
const mockKeystore = new Map<string, string>();
let mockConnection: { status: string; baseUrl?: string } = {
	status: "loading",
};
let mockMe: () => Promise<unknown> = async () => me;
const mockKeys = jest.fn();
const mockOpenKeys = jest.fn();
let mockUnlock: PasswordUnlock | null = null;
let mockClientOptions: { newIdempotencyKey?: () => string } | null = null;

jest.mock("@/data/sqlite-store", () => ({
	// Called when session.tsx loads, before the store below exists.
	createSqliteStore: () => ({
		get: (k: string) => mockStore.get(k),
		set: (k: string, v: string) => mockStore.set(k, v),
		delete: (k: string) => mockStore.delete(k),
		keys: (p: string) => mockStore.keys(p),
	}),
}));
jest.mock("@/lib/secure-store", () => ({
	secureStore: {
		getItemAsync: async (k: string) => mockKeystore.get(k) ?? null,
		setItemAsync: async (k: string, v: string) => {
			mockKeystore.set(k, v);
		},
		deleteItemAsync: async (k: string) => {
			mockKeystore.delete(k);
		},
	},
}));
const mockSweep = jest.fn(async (_keep: string | null) => {});
jest.mock("@/data/engine-db/sweep", () => ({
	sweepEngineDbs: (keep: string | null) => mockSweep(keep),
}));
jest.mock("@/auth/server-connection", () => ({
	useServerConnection: () => ({ connection: mockConnection }),
}));
const mockClient = () => ({
	platform: { me: () => mockMe() },
	protection: { keys: mockKeys, openKeys: mockOpenKeys },
});
jest.mock("@retrospend/api-client", () => ({
	// Where each call goes is account-api.test.ts; here they all go out.
	clientOver: () => mockClient(),
	callOn: () => undefined,
	createRetrospendClient: (options: { newIdempotencyKey?: () => string }) => {
		mockClientOptions = options;
		return mockClient();
	},
}));
jest.mock("@/crypto/native", () => ({
	getPrimitives: async () => {
		throw new Error("no native module here");
	},
}));
jest.mock("@retrospend/api-contract", () => ({}));
jest.mock("expo-crypto", () => ({ randomUUID: () => "key-1" }));
jest.mock("./auth-api", () => ({
	createAuthApi: () => ({
		clearLocal: async () => undefined,
		signOut: async () => undefined,
		signIn: async () => {
			mockKeystore.set("retrospend.bearer.test", "t");
			return { status: "signedIn" };
		},
		takeUnlock: () => mockUnlock,
	}),
}));
jest.mock("@/features/feedback/runtime", () => ({
	getErrorLog: () => ({ clear: async () => undefined }),
}));
jest.mock("@/features/settings/security/exportFiles", () => ({
	sweepExports: () => undefined,
}));
jest.mock("@/push/control", () => ({
	createPushControl: () => null,
	forgetServerPush: async () => undefined,
}));

const seen: SessionState[] = [];
const seenBaseUrls: (string | null)[] = [];
const seenOutboxScopes: (string | undefined)[] = [];
let live: ReturnType<typeof useSession>;
function Probe() {
	const session = useSession();
	live = session;
	seenOutboxScopes.push(session.local?.outbox.scope);
	seen.push(session.state);
	seenBaseUrls.push(session.baseUrl);
	return null;
}

async function boot(opts: { token: boolean; cached: boolean }) {
	seen.length = 0;
	mockKeystore.clear();
	await mockStore.set("app:first-run", "x");
	if (opts.token) mockKeystore.set(tokenKey(BASE), "t");
	if (opts.cached) await createReadCache(mockStore, BASE).write("me", 1, me);
	mockConnection = { status: "loading" };
	let tree: { update(el: unknown): void };
	await act(async () => {
		tree = create(createElement(SessionProvider, null, createElement(Probe)));
	});
	const again = () =>
		tree.update(createElement(SessionProvider, null, createElement(Probe)));
	return Object.assign(
		() => {
			// The saved server is read: the connection turns connected.
			mockConnection = { status: "connected", baseUrl: BASE };
			again();
		},
		{ again },
	);
}

async function coldStart(opts: { token: boolean; cached: boolean }) {
	const connect = await boot(opts);
	await act(async () => {
		connect();
	});
}

const statuses = () => seen.map((s) => s.status);

beforeEach(() => mockSweep.mockClear());
afterEach(() => {
	jest.useRealTimers();
	mockMe = async () => me;
});

describe("the client", () => {
	it("makes its own idempotency keys, since Hermes has no crypto.randomUUID", async () => {
		mockClientOptions = null;
		await coldStart({ token: true, cached: true });
		const options = mockClientOptions as {
			newIdempotencyKey?: () => string;
		} | null;
		expect(typeof options?.newIdempotencyKey).toBe("function");
		expect(options?.newIdempotencyKey?.()).toBe("key-1");
	});
});

describe("the account's outbox", () => {
	it("is filed under the scope push uses for the same account", async () => {
		await coldStart({ token: true, cached: true });
		expect(seenOutboxScopes.at(-1)).toBe(
			pushScope({ baseUrl: BASE, meId: me.id }),
		);
	});
});

describe("the server address", () => {
	it("is shared, so the device engine can name its database for this server", async () => {
		seenBaseUrls.length = 0;
		await coldStart({ token: true, cached: true });
		expect(seenBaseUrls[0]).toBeNull();
		expect(seenBaseUrls.at(-1)).toBe(BASE);
	});
});

describe("cold start", () => {
	it("opens signed in from the cache with no signed-out render in between", async () => {
		await coldStart({ token: true, cached: true });
		expect(statuses()).not.toContain("signedOut");
		expect(statuses()[0]).toBe("loading");
		expect(seen.at(-1)).toMatchObject({ status: "signedIn", offline: false });
	});

	it("is signed in before /me answers", async () => {
		mockMe = () => new Promise(() => {});
		await coldStart({ token: true, cached: true });
		expect(seen.at(-1)).toMatchObject({ status: "signedIn", me });
		expect(statuses()).not.toContain("signedOut");
	});

	it("ends the session when /me says 401 after the optimistic open", async () => {
		let reject: (e: unknown) => void = () => {};
		mockMe = () => new Promise((_, r) => (reject = r));
		await coldStart({ token: true, cached: true });
		expect(seen.at(-1)).toMatchObject({ status: "signedIn", me });
		await act(async () => {
			reject({ status: 401 });
		});
		expect(seen.at(-1)).toEqual({ status: "signedOut", expired: true });
		expect(mockKeystore.has(tokenKey(BASE))).toBe(false);
	});

	it("falls back to offline after the timeout when /me hangs and nothing is cached", async () => {
		jest.useFakeTimers();
		mockMe = () => new Promise(() => {});
		const connect = await boot({ token: true, cached: false });
		await act(async () => {
			connect();
			await jest.advanceTimersByTimeAsync(3900);
		});
		expect(statuses()).toEqual(["loading", "loading"]);
		await act(async () => {
			await jest.advanceTimersByTimeAsync(4100);
		});
		expect(seen.at(-1)).toMatchObject({
			status: "signedIn",
			me: null,
			offline: true,
		});
		expect(statuses()).not.toContain("signedOut");
	});

	it("goes to sign-in when there is no token", async () => {
		await coldStart({ token: false, cached: false });
		expect(seen.at(-1)).toEqual({ status: "signedOut", expired: false });
		expect(statuses()).not.toContain("signedIn");
	});

	it("goes to sign-in when no server is saved", async () => {
		seen.length = 0;
		mockConnection = { status: "loading" };
		let tree: { update(el: unknown): void };
		await act(async () => {
			tree = create(createElement(SessionProvider, null, createElement(Probe)));
		});
		expect(seen.at(-1)).toEqual({ status: "loading" });
		mockConnection = { status: "none" };
		await act(async () => {
			tree.update(createElement(SessionProvider, null, createElement(Probe)));
		});
		expect(seen.at(-1)).toEqual({ status: "signedOut", expired: false });
	});
});

// The Keychain item the key holder writes (src/protection/key-holder.ts), for
// this server's account u1.
const KEYS_ITEM = "retrospend.protection.keys";
const MADE = "2026-12-24T10:00:00.000Z";
const storedKeys = (userId = "u1", change: string | null = null) =>
	JSON.stringify({
		v: 1,
		change,
		publicKey: "A".repeat(43),
		account: engineScope(BASE, userId),
		createdAt: MADE,
		accountKey: "A".repeat(43),
		collectionKeys: [["00112233445566778899aabbccddeeff", "A".repeat(43)]],
	});

describe("the account's keys", () => {
	const settle = () => act(async () => {});
	/** A start with keys left on the phone, and what the server says of them. */
	async function start(opts: {
		token: boolean;
		keysOf?: string;
		change?: string;
		reinstalled?: boolean;
	}) {
		const connect = await boot({ token: opts.token, cached: opts.token });
		if (opts.reinstalled) await mockStore.delete("app:first-run");
		mockKeystore.set(KEYS_ITEM, storedKeys(opts.keysOf, opts.change));
		await act(async () => {
			connect();
		});
		await settle();
	}
	const held = () => mockKeystore.has(KEYS_ITEM);

	beforeEach(() => {
		mockUnlock = null;
		mockOpenKeys.mockReset();
		mockKeys.mockReset().mockResolvedValue({ createdAt: MADE });
	});

	it("P06: stay on the phone for the signed-in account", async () => {
		await start({ token: true });
		expect(mockKeys).toHaveBeenCalledTimes(1);
		expect(held()).toBe(true);
	});

	it("P08: go on a sign-out", async () => {
		await start({ token: true });
		await act(async () => {
			await live.signOut();
		});
		expect(held()).toBe(false);
	});

	it("P08: go when the server ended the session", async () => {
		let reject: (e: unknown) => void = () => {};
		mockMe = () => new Promise((_, r) => (reject = r));
		await start({ token: true });
		expect(held()).toBe(true);
		await act(async () => {
			reject({ status: 401 });
		});
		await settle();
		expect(held()).toBe(false);
	});

	it("P08: go when they are another account's, or an earlier install's with nobody signed in", async () => {
		await start({ token: true, keysOf: "u2" });
		expect(held()).toBe(false);
		await start({ token: false });
		expect(held()).toBe(false);
	});

	it("P19: stay when the session ends after the server lost the key set of a protected account", async () => {
		let reject: (e: unknown) => void = () => {};
		mockMe = async () => ({ ...me, id: "u19", protection: "ON" });
		await coldStart({ token: true, cached: false });
		mockKeys.mockRejectedValue(
			Object.assign(new Error("x"), { status: 404, code: "not_found" }),
		);
		mockMe = () => new Promise((_, r) => (reject = r));
		const connect = await boot({ token: true, cached: false });
		await createReadCache(mockStore, BASE).write("me", 1, { ...me, id: "u19" });
		mockKeystore.set(KEYS_ITEM, storedKeys("u19"));
		await act(async () => {
			connect();
		});
		await settle();
		expect(JSON.parse(mockKeystore.get(KEYS_ITEM) ?? "{}").change).toBe("set");
		await act(async () => {
			reject({ status: 401 });
		});
		await settle();
		expect(live.state).toEqual({ status: "signedOut", expired: true });
		expect(held()).toBe(true);
		await start({ token: false, keysOf: "u19", change: "set" });
		expect(held()).toBe(true);
	});

	it("P08: go on a sign-out and on a reinstall even when the server lost their key set", async () => {
		mockMe = async () => ({ ...me, id: "u19", protection: "ON" });
		mockKeys.mockRejectedValue(
			Object.assign(new Error("x"), { status: 404, code: "not_found" }),
		);
		const connect = await boot({ token: true, cached: false });
		mockKeystore.set(KEYS_ITEM, storedKeys("u19", "set"));
		await act(async () => {
			connect();
		});
		await settle();
		expect(held()).toBe(true);
		await act(async () => {
			await live.signOut();
		});
		expect(held()).toBe(false);
		await start({ token: false, change: "set", reinstalled: true });
		expect(held()).toBe(false);
	});

	it("P08: go when the server says the key set changed", async () => {
		mockKeys.mockResolvedValue({ createdAt: "2026-12-25T10:00:00.000Z" });
		await start({ token: true });
		expect(held()).toBe(false);
	});

	it("P47: a sign-out keeps the answer that protection is on, and the server cannot take it back", async () => {
		mockMe = async () => ({ ...me, id: "u9", protection: "ON" });
		await coldStart({ token: true, cached: false });
		await act(async () => {
			await live.signOut();
		});
		// A new state object over the same keystore: the next app start.
		const { createProtectionState } = jest.requireActual("@/protection/state");
		const { secureStore } = require("@/lib/secure-store");
		const next = createProtectionState(secureStore);
		const scope = pushScope({ baseUrl: BASE, meId: "u9" });
		expect(await next.learn(scope, { protection: "OFF" })).toBe("protected");
	});

	it("P07: a sign-in opens them with its own derivation before the app shows, and a failure there does not stop it", async () => {
		await start({ token: false });
		const wipe = jest.fn();
		mockUnlock = {
			secret: "SECRET",
			wrapKey: new Uint8Array(32),
			kdf: { salt: "", memoryKiB: 1, passes: 1 },
			wipe,
		};
		const statusAtOpen: string[] = [];
		mockOpenKeys.mockImplementation(async () => {
			statusAtOpen.push(live.state.status);
			throw new Error("Network request failed");
		});
		await act(async () => {
			await live.signIn("ana@example.com", "typed");
		});
		expect(mockOpenKeys.mock.calls[0]?.[0]).toEqual({ authKey: "SECRET" });
		expect(statusAtOpen).toEqual(["signedOut"]);
		expect(live.state.status).toBe("signedIn");
		expect(wipe).toHaveBeenCalled();
	});

	it("P08: wipes the derivation of a sign-in that could not read the profile", async () => {
		await start({ token: false });
		const wipe = jest.fn();
		mockUnlock = { wipe } as unknown as PasswordUnlock;
		mockMe = async () => {
			throw new Error("Network request failed");
		};
		await act(async () => {
			await live.signIn("ana@example.com", "typed");
		});
		expect(wipe).toHaveBeenCalledTimes(1);
		expect(mockOpenKeys).not.toHaveBeenCalled();
	});

	it("P08: wipes the derivation when the profile cannot be stored", async () => {
		await start({ token: false });
		const wipe = jest.fn();
		mockUnlock = { wipe } as unknown as PasswordUnlock;
		const full = jest
			.spyOn(mockStore, "set")
			.mockRejectedValue(new Error("full"));
		await act(async () => {
			await expect(live.signIn("ana@example.com", "typed")).rejects.toThrow(
				"full",
			);
		});
		full.mockRestore();
		expect(wipe).toHaveBeenCalledTimes(1);
	});

	it("P08: wipes the derivation when the server is changed on the two-factor step", async () => {
		const connect = await boot({ token: false, cached: false });
		await act(async () => {
			connect();
		});
		const wipe = jest.fn();
		mockUnlock = { wipe } as unknown as PasswordUnlock;
		await act(async () => {
			mockConnection = { status: "none" };
			connect.again();
		});
		expect(wipe).toHaveBeenCalledTimes(1);
	});
});

// The device engine keeps files on the phone for the account it runs for; the
// sweep leaves only the signed-in account's (data/engine-db/sweep.ts).
describe("a turn-on or turn-off under way", () => {
	const settle = () => act(async () => {});
	const scopeOf = (id: string) => accountScope(BASE, id);
	/** Turning on for the signed-in account; it ends only when it is aborted. */
	async function running(): Promise<AbortSignal> {
		let signal: AbortSignal | undefined;
		const turnOn = (_: unknown, s: AbortSignal) => {
			signal = s;
			return new Promise(() => undefined);
		};
		await act(async () => {
			expect(protectionRun.show(scopeOf("u1"), "on")).toBe(true);
			void protectionRun.confirm(
				protectionRun.get(scopeOf("u1")) as never,
				{ lifecycle: { turnOn } as never, readBack: async () => "unknown" },
				async () => true,
			);
		});
		expect(protectionRun.get(scopeOf("u1"))?.phase).toBe("running");
		return signal as AbortSignal;
	}
	beforeEach(() => {
		mockUnlock = null;
		mockMe = async () => me;
		mockKeys.mockReset().mockResolvedValue({ createdAt: MADE });
	});

	it("is aborted and forgotten on a sign-out, before anything is waited for", async () => {
		await coldStart({ token: true, cached: true });
		const signal = await running();
		await act(async () => {
			const out = live.signOut();
			expect(signal.aborted).toBe(true);
			await out;
		});
		expect(protectionRun.get(scopeOf("u1"))).toBeNull();
		expect(protectionRun.show(scopeOf("u1"), "off")).toBe(false);
	});

	it("is aborted and forgotten when the server ends the session", async () => {
		let reject: (e: unknown) => void = () => {};
		mockMe = () => new Promise((_, r) => (reject = r));
		await coldStart({ token: true, cached: true });
		const signal = await running();
		await act(async () => reject({ status: 401 }));
		await settle();
		expect(signal.aborted).toBe(true);
		expect(protectionRun.get(scopeOf("u1"))).toBeNull();
	});

	it("is not the next account's", async () => {
		await coldStart({ token: true, cached: true });
		await running();
		await act(async () => live.signOut());
		mockMe = async () => ({ ...me, id: "u2" });
		await act(async () => {
			await live.signIn("b@example.test", "pw");
		});
		expect(live.state).toMatchObject({ status: "signedIn", me: { id: "u2" } });
		expect(protectionRun.get(scopeOf("u2"))).toBeNull();
		expect(protectionRun.get(scopeOf("u1"))).toBeNull();
		expect(protectionRun.show(scopeOf("u2"), "on")).toBe(true);
	});
});

describe("the device engine's files", () => {
	const mine = engineScope(BASE, "u1");

	it("keeps the signed-in account's at the app start", async () => {
		mockMe = () => new Promise(() => {});
		await coldStart({ token: true, cached: true });
		expect(mockSweep.mock.calls).toEqual([[mine]]);
	});

	it("keeps none once the session ended on the server, which skips sign-out", async () => {
		let reject: (e: unknown) => void = () => {};
		mockMe = () => new Promise((_, r) => (reject = r));
		await coldStart({ token: true, cached: true });
		await act(async () => {
			reject({ status: 401 });
		});
		expect(mockSweep.mock.calls).toEqual([[mine], [null]]);
	});

	it("keeps none when nobody is signed in at the app start", async () => {
		await coldStart({ token: false, cached: false });
		expect(mockSweep.mock.calls).toEqual([[null]]);
	});

	it("waits while an account is signed in but its profile is not loaded", async () => {
		jest.useFakeTimers();
		mockMe = () => new Promise(() => {});
		const connect = await boot({ token: true, cached: false });
		await act(async () => {
			connect();
			await jest.advanceTimersByTimeAsync(3900);
		});
		await act(async () => {
			await jest.advanceTimersByTimeAsync(4100);
		});
		expect(seen.at(-1)).toMatchObject({ status: "signedIn", me: null });
		expect(mockSweep).not.toHaveBeenCalled();
	});
});
