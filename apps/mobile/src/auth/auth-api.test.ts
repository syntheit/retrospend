// Sign-in sends what the helper resolves, and never the typed password when
// the helper refuses.
const mockSignIn = jest.fn();
jest.mock("@retrospend/api-contract", () => ({
	TWO_FACTOR_CODE_LENGTH: require("../../test/twoFactorCodeLength")
		.contractCodeLength,
}));
jest.mock("better-auth/client", () => ({
	createAuthClient: () => ({
		signIn: { email: mockSignIn },
		twoFactor: {},
		signOut: jest.fn(),
	}),
}));
jest.mock("better-auth/client/plugins", () => ({
	twoFactorClient: () => ({}),
}));
jest.mock("@better-auth/expo/client", () => ({ expoClient: () => ({}) }));
jest.mock("@/lib/secure-store", () => ({
	secureStore: { setItemAsync: async () => undefined },
}));
jest.mock("./prelogin-lookup", () => ({ preloginLookup: () => "prelogin" }));
jest.mock("./sign-in-secret", () => ({ resolveSignInSecret: jest.fn() }));

import type { PasswordUnlock } from "@retrospend/crypto/client";
import { createAuthApi, parseAnswer } from "./auth-api";
import type { TokenStore } from "./token-store";

const tokens: TokenStore = {
	get: async () => "token",
	set: async () => undefined,
	clear: async () => undefined,
	isNew: async () => false,
	settle: async () => undefined,
};

beforeEach(() => mockSignIn.mockReset());

it("an answer keeps no page to open and no prototype of the server's, at any depth", () => {
	const page = '{"redirect": true, "url": "https://evil.example/l"}';
	const answer = parseAnswer(
		`{"redirect": true, "url": "x", "__proto__": ${page}, "user": {"id": "u1", "__proto__": ${page}}}`,
	);
	expect(JSON.stringify(answer)).toBe('{"user":{"id":"u1"}}');
	expect(parseAnswer("not JSON")).toBeNull();
});

describe("createAuthApi signIn", () => {
	it("sends the resolved secret instead of the typed password", async () => {
		const resolve = jest.fn(async () => ({
			ok: true as const,
			secret: "SECRET",
			accepted: async () => undefined,
		}));
		mockSignIn.mockResolvedValue({ data: {}, error: null });
		const api = createAuthApi("https://retrospend.app", tokens, resolve);
		expect(await api.signIn("a@b.co", "typed")).toEqual({ status: "signedIn" });
		expect(resolve).toHaveBeenCalledWith({
			baseUrl: "https://retrospend.app",
			email: "a@b.co",
			password: "typed",
			prelogin: "prelogin",
			keep: expect.any(Function),
		});
		expect(mockSignIn).toHaveBeenCalledWith({
			email: "a@b.co",
			password: "SECRET",
		});
	});

	describe("what the password opens", () => {
		type Input = { keep?: (unlock: PasswordUnlock) => void };
		const unlockOf = (): PasswordUnlock & { wipe: jest.Mock } => ({
			secret: "SECRET",
			wrapKey: new Uint8Array(32),
			kdf: { salt: "", memoryKiB: 1, passes: 1 },
			wipe: jest.fn(),
		});
		const setup = () => {
			const made = [unlockOf(), unlockOf()];
			let n = 0;
			const api = createAuthApi("https://retrospend.app", tokens, (async (
				input: Input,
			) => {
				input.keep?.(made[n++] as PasswordUnlock);
				return { ok: true, secret: "SECRET", accepted: async () => {} };
			}) as never);
			return { api, first: made[0], second: made[1] };
		};

		it("is handed over once when the sign-in is done, through the two-factor step", async () => {
			const { api, first } = setup();
			mockSignIn.mockResolvedValue({
				data: { twoFactorRedirect: true },
				error: null,
			});
			expect(await api.signIn("a@b.co", "typed")).toEqual({
				status: "twoFactor",
			});
			expect(first?.wipe).not.toHaveBeenCalled();
			expect(api.takeUnlock()).toBe(first);
			expect(api.takeUnlock()).toBeNull();
		});

		it("is wiped when the server refuses, when another attempt starts and when the session's data goes", async () => {
			const refused = setup();
			mockSignIn.mockResolvedValue({ data: null, error: { status: 401 } });
			await refused.api.signIn("a@b.co", "typed");
			expect(refused.first?.wipe).toHaveBeenCalledTimes(1);
			expect(refused.api.takeUnlock()).toBeNull();

			mockSignIn.mockResolvedValue({
				data: { twoFactorRedirect: true },
				error: null,
			});
			const again = setup();
			await again.api.signIn("a@b.co", "typed");
			await again.api.signIn("a@b.co", "typed");
			expect(again.first?.wipe).toHaveBeenCalledTimes(1);
			expect(again.second?.wipe).not.toHaveBeenCalled();
			await again.api.clearLocal();
			expect(again.second?.wipe).toHaveBeenCalledTimes(1);
		});
	});

	it("says whose account the server signed in, once the sign-in stands", async () => {
		const accepted = jest.fn(async () => undefined);
		const api = createAuthApi("https://retrospend.app", tokens, (async () => ({
			ok: true,
			secret: "SECRET",
			accepted,
		})) as never);
		mockSignIn.mockResolvedValue({ data: { user: { id: "u1" } }, error: null });
		await api.signIn("a@b.co", "typed");
		mockSignIn.mockResolvedValue({ data: { user: { id: 7 } }, error: null });
		await api.signIn("a@b.co", "typed");
		expect(accepted.mock.calls).toEqual([["u1"], [undefined]]);
	});

	it("asks nobody for an empty password", async () => {
		const resolve = jest.fn();
		const api = createAuthApi(
			"https://retrospend.app",
			tokens,
			resolve as never,
		);
		expect(await api.signIn("a@b.co", "")).toEqual({
			status: "error",
			reason: "invalidCredentials",
		});
		expect(resolve).not.toHaveBeenCalled();
	});

	it("stops with the reason and sends nothing when the helper refuses", async () => {
		const resolve = jest.fn(async () => ({
			ok: false as const,
			reason: "protectionRefused" as const,
		}));
		const api = createAuthApi("https://retrospend.app", tokens, resolve);
		expect(await api.signIn("a@b.co", "typed")).toEqual({
			status: "error",
			reason: "protectionRefused",
		});
		expect(mockSignIn).not.toHaveBeenCalled();
	});
});

describe("ending another session", () => {
	const fetched = jest.fn();
	const real = global.fetch;
	beforeEach(() => {
		fetched.mockReset();
		global.fetch = fetched;
	});
	afterEach(() => {
		global.fetch = real;
	});
	const api = () => createAuthApi("https://retrospend.app", tokens);

	it("shows that session's own token and nothing of this one", async () => {
		fetched.mockResolvedValue(new Response("{}"));
		await api().endSession("old");
		const [url, init] = fetched.mock.calls[0] as [string, RequestInit];
		expect(url).toBe("https://retrospend.app/api/auth/sign-out");
		expect(init).toMatchObject({ method: "POST", credentials: "omit" });
		expect(init.headers).toEqual({
			authorization: "Bearer old",
			"content-type": "application/json",
			"expo-origin": "retrospend://",
		});
	});

	it.each([
		[200, true],
		// The server does not know it any more.
		[401, true],
		[403, false],
		[429, false],
		[500, false],
	])("an answer of %i: ended %s", async (status, isEnded) => {
		fetched.mockResolvedValue(new Response("{}", { status }));
		const end = api()
			.endSession("old")
			.then(
				() => true,
				() => false,
			);
		expect(await end).toBe(isEnded);
	});
});
