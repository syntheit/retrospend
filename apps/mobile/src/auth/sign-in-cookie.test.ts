import { createAuthApi } from "./auth-api";
import { createTokenStore } from "./token-store";

// better-auth's own client keeps a session cookie in the keystore beside the
// app's token. A phone that signs out with no network leaves the session alive
// on the server, so the cookie has to go from the phone. The real client runs
// here (better-auth's and Expo's), over a fake network.

const BASE = "https://srv.example";
const mockItems = new Map<string, string>();
jest.mock("@/lib/secure-store", () => ({
	secureStore: {
		getItem: (k: string) => mockItems.get(k) ?? null,
		setItem: (k: string, v: string) => void mockItems.set(k, v),
		getItemAsync: async (k: string) => mockItems.get(k) ?? null,
		setItemAsync: async (k: string, v: string) => void mockItems.set(k, v),
		deleteItemAsync: async (k: string) => void mockItems.delete(k),
	},
}));
jest.mock("expo-linking", () => ({ createURL: (p: string) => `app://${p}` }));
jest.mock("expo-network", () => ({
	addNetworkStateListener: () => ({ remove: () => undefined }),
}));

const COOKIE = "session-cookie-value";
let online = true;
const real = global.fetch;
beforeEach(() => {
	online = true;
	mockItems.clear();
	global.fetch = (async () => {
		if (!online) throw new TypeError("Network request failed");
		return new Response(
			JSON.stringify({ token: "t", user: { id: "u1", email: "a@b.co" } }),
			{
				headers: {
					"content-type": "application/json",
					"set-auth-token": "bearer-value",
					"set-cookie": `better-auth.session_token=${COOKIE}; Path=/; Max-Age=600000`,
				},
			},
		);
	}) as typeof fetch;
});
afterEach(() => {
	global.fetch = real;
});

it.each([
	// Expo's client empties its cookie as it asks to sign out.
	["a sign-out the server never heard of", true],
	// Nobody signs out then: the app only drops what it holds.
	["the server ended the session", false],
])(
	"nothing of the session stays in the keystore after %s",
	async (_, signsOut) => {
		const tokens = createTokenStore(BASE);
		const api = createAuthApi(BASE, tokens, async () => ({
			ok: true,
			secret: "derived",
			accepted: async () => undefined,
		}));
		expect(await api.signIn("a@b.co", "typed")).toEqual({
			status: "signedIn",
		});
		const kept = () => JSON.stringify([...mockItems]);
		expect(kept()).toContain(COOKIE);
		online = false;
		if (signsOut) await api.signOut();
		await tokens.clear();
		await api.clearLocal();
		expect(kept()).not.toContain(COOKIE);
		expect(kept()).not.toContain("bearer-value");
		expect(kept()).not.toContain("a@b.co");
	},
);
