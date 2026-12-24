import { createElement } from "react";
import { createReadCache } from "@/data/cache";
import { engineScope } from "@/data/engine-db/names";
import { createMemoryStore, StoreNotReady } from "@/data/store";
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
const mockClearChoices = jest.fn(async () => {});
const mockForgetPlain = jest.fn(async () => {});
const mockKeystore = new Map<string, string>();
let mockConnection: { status: string; baseUrl?: string } = {
	status: "loading",
};
let mockMe: () => Promise<unknown> = async () => me;
let mockClientOptions: { newIdempotencyKey?: () => string } | null = null;

jest.mock("@/data/sqlite-store", () => ({
	// Called when session.tsx loads, before the store below exists.
	createSqliteStore: () => ({
		get: (k: string) => mockStore.get(k),
		set: (k: string, v: string) => mockStore.set(k, v),
		delete: (k: string) => mockStore.delete(k),
		keys: (p: string) => mockStore.keys(p),
	}),
	screenChoices: { clear: () => mockClearChoices() },
	forgetPlainStore: () => mockForgetPlain(),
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
jest.mock("@retrospend/api-client", () => ({
	createRetrospendClient: (options: { newIdempotencyKey?: () => string }) => {
		mockClientOptions = options;
		return { platform: { me: () => mockMe() } };
	},
}));
jest.mock("expo-crypto", () => ({ randomUUID: () => "key-1" }));
jest.mock("./auth-api", () => ({
	createAuthApi: () => ({
		clearLocal: async () => undefined,
		signOut: async () => undefined,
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
let signOut: (options?: { discardUnsynced?: boolean }) => Promise<void> =
	async () => {};
let retryStore: () => void = () => {};
function Probe() {
	const session = useSession();
	signOut = session.signOut;
	retryStore = session.retryStore;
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
	return () => {
		// The saved server is read: the connection turns connected.
		mockConnection = { status: "connected", baseUrl: BASE };
		tree.update(createElement(SessionProvider, null, createElement(Probe)));
	};
}

async function coldStart(opts: { token: boolean; cached: boolean }) {
	const connect = await boot(opts);
	await act(async () => {
		connect();
	});
}

const statuses = () => seen.map((s) => s.status);

beforeEach(() => {
	mockSweep.mockClear();
	mockClearChoices.mockClear();
	mockForgetPlain.mockClear();
});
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

// The device engine keeps files on the phone for the account it runs for; the
// sweep leaves only the signed-in account's (data/engine-db/sweep.ts).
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

describe("what screens remember for the person (searches, settle method, People tab)", () => {
	it("goes at sign-out, not before", async () => {
		await coldStart({ token: true, cached: true });
		expect(mockClearChoices).not.toHaveBeenCalled();
		await act(async () => signOut());
		expect(seen.at(-1)).toEqual({ status: "signedOut", expired: false });
		expect(mockClearChoices).toHaveBeenCalledTimes(1);
		// With it the file an earlier build kept.
		expect(mockForgetPlain).toHaveBeenCalledTimes(1);
	});

	it("goes when the session ended on the server", async () => {
		mockMe = async () => Promise.reject({ status: 401 });
		await coldStart({ token: true, cached: true });
		expect(seen.at(-1)).toEqual({ status: "signedOut", expired: true });
		expect(mockClearChoices).toHaveBeenCalled();
		// Not the plain file: unsent changes in it may still be the only copy.
		expect(mockForgetPlain).not.toHaveBeenCalled();
	});
});

describe("unsent changes", () => {
	const entry = `outbox:${pushScope({ baseUrl: BASE, meId: me.id })}:0000000001:c1`;
	const waiting = async () => (await mockStore.keys("outbox:")).length;
	beforeEach(() => mockStore.set(entry, "{}"));
	afterEach(() => mockStore.delete(entry));

	it("outlive a session the server ended and a plain sign-out", async () => {
		mockMe = async () => Promise.reject({ status: 401 });
		await coldStart({ token: true, cached: true });
		expect(seen.at(-1)).toEqual({ status: "signedOut", expired: true });
		expect(await waiting()).toBe(1);
		mockMe = async () => me;
		await coldStart({ token: true, cached: true });
		await act(async () => signOut());
		expect(await waiting()).toBe(1);
	});

	it("go only when the person signs out and says to drop them", async () => {
		await coldStart({ token: true, cached: true });
		await act(async () => signOut({ discardUnsynced: true }));
		expect(await waiting()).toBe(0);
	});
});

describe("a store that cannot be opened yet", () => {
	it("is not a sign-out: it is tried again, and nothing is swept or cleared meanwhile", async () => {
		jest.useFakeTimers();
		const get = jest
			.spyOn(mockStore, "get")
			.mockRejectedValue(new StoreNotReady("locked"));
		const connect = await boot({ token: true, cached: true });
		await act(async () => {
			connect();
			await jest.advanceTimersByTimeAsync(2500);
		});
		expect(seen.at(-1)).toEqual({ status: "notReady" });
		expect(statuses()).not.toContain("signedOut");
		expect(mockSweep).not.toHaveBeenCalled();
		expect(mockKeystore.has(tokenKey(BASE))).toBe(true);
		// Try again asks at once, without waiting for the next try.
		const asked = get.mock.calls.length;
		await act(async () => retryStore());
		expect(get.mock.calls.length).toBe(asked + 1);
		get.mockRestore();
		await act(async () => {
			await jest.advanceTimersByTimeAsync(1000);
		});
		expect(seen.at(-1)).toMatchObject({ status: "signedIn", me });
		expect(statuses()).not.toContain("signedOut");
	});
});
