import { serverKey } from "@/lib/origin-key";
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
let asked: Request[] = [];
const real = global.fetch;
beforeEach(() => {
	online = true;
	asked = [];
	mockItems.clear();
	global.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		if (!online) throw new TypeError("Network request failed");
		asked.push(new Request(input, init));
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

// Written out as @better-auth/expo 1.7.10 left it in the keystore, so an app
// that is updated goes on where it was.
it("reads the cookies an app with the older client kept", async () => {
	const kept = {
		"__Secure-better-auth.two_factor": {
			value: "2fa-qlRsffdgXyxzRMYEuyEW.V7RzKmbW6M804PW6Tve/PDLjUip7NAins=",
			expires: "2099-12-30T19:09:41.179Z",
		},
		"retrospend.known_device": {
			value: "b1dd7fe618beef7bba16dd9e27c913d1.8cc522fdf1d4f98a",
			expires: "2099-12-30T19:09:41.181Z",
		},
	};
	mockItems.set(`retrospend_${serverKey(BASE)}_cookie`, JSON.stringify(kept));
	const api = createAuthApi(BASE, createTokenStore(BASE));
	expect(await api.verifyCode("123 456")).toEqual({ status: "signedIn" });
	expect(asked.map((r) => new URL(r.url).pathname)).toEqual([
		"/api/auth/two-factor/verify-totp",
	]);
	const cookie = asked[0]?.headers.get("cookie") ?? "";
	for (const [name, { value }] of Object.entries(kept))
		expect(cookie).toContain(`${name}=${value}`);
});
