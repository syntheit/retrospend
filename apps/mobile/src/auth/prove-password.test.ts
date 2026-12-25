// The password of an account whose key set a reset deleted while protection was
// off: what is sent to prove it, and what never is.
import type { Primitives } from "@retrospend/crypto";
import { deriveSignInSecret } from "@retrospend/crypto/client";
import { loadWebSodium } from "@retrospend/crypto/web";
import { accountScope } from "@/data/scope";
import type { SignInStep } from "./auth-api";

// Each one is a full Argon2id run (64 MiB, 3 passes).
jest.setTimeout(120_000);
const mockItems = new Map<string, string>();
jest.mock("@/lib/secure-store", () => ({
	secureStore: {
		getItemAsync: async (k: string) => mockItems.get(k) ?? null,
		setItemAsync: async (k: string, v: string) => void mockItems.set(k, v),
		deleteItemAsync: async (k: string) => void mockItems.delete(k),
	},
}));
jest.mock("@/data/ids", () => ({ newClientId: () => "key" }));
const mockAnswers = { signIn: "argon2id" as "argon2id" | "old", asked: "" };
jest.mock("./prelogin-lookup", () => ({
	preloginLookup: (_base: string, email: string) => async () => {
		mockAnswers.asked = email;
		return mockAnswers.signIn === "old"
			? { signIn: "old", kdf: null }
			: { signIn: "argon2id", kdf: mockKdf };
	},
}));
const mockKdf = { salt: "oKGio6SlpqeoqaqrrK2urw", memoryKiB: 65536, passes: 3 };

const BASE = "https://example.test";
const ME = "user-1";
const EMAIL = "ana@example.com";
const PASSWORD = "New passphrase 1";

let prove: typeof import("./prove-password").provePassword;
let state: typeof import("@/protection/state").protectionState;
let right: string;
beforeAll(async () => {
	const sodium = await loadWebSodium();
	jest.doMock("react-native-libsodium", () => ({ ...sodium }));
	({ provePassword: prove } = require("./prove-password"));
	({ protectionState: state } = require("@/protection/state"));
	const p: Primitives = await require("@/crypto/native").getPrimitives();
	right = await deriveSignInSecret(
		{ primitives: async () => p },
		PASSWORD,
		mockKdf,
	);
});

let me: { id: string; email: string; protection: "ON" | "OFF" };
let signIn: jest.Mock<Promise<SignInStep>, [string, string]>;
let dropCode: jest.Mock<Promise<void>, []>;
beforeEach(async () => {
	mockItems.clear();
	mockAnswers.signIn = "argon2id";
	dropCode = jest.fn(async () => undefined);
	me = { id: ME, email: EMAIL, protection: "OFF" };
	// The server knows the derived value and nothing else.
	signIn = jest.fn(
		async (_email: string, secret: string): Promise<SignInStep> =>
			secret === right
				? { status: "signedIn" }
				: { status: "error", reason: "invalidCredentials" },
	);
	await state.learn(accountScope(BASE, ME), { protection: "ON" });
});
const proof = (password = PASSWORD) =>
	prove({
		baseUrl: BASE,
		userId: ME,
		api: { platform: { me: async () => me } } as never,
		password,
		session: { signIn, dropCode },
	});
const sent = () => JSON.stringify(signIn.mock.calls);

it("signs in again with the derived value, for the address the account has now", async () => {
	me.email = "ana.new@example.com";
	expect(await proof()).toEqual({ ok: true, secret: right });
	expect(signIn.mock.calls).toEqual([["ana.new@example.com", right]]);
	expect(mockAnswers.asked).toBe("ana.new@example.com");
	expect(sent()).not.toContain(PASSWORD);
});

it("a wrong password is one, and only its derived value left", async () => {
	expect(await proof("Another one 22")).toEqual({
		ok: false,
		reason: "wrongPassword",
	});
	expect(sent()).not.toContain("Another one");
});

it("a code the account is asked for comes after the right password", async () => {
	signIn.mockResolvedValue({ status: "twoFactor" });
	expect(await proof()).toEqual({ ok: true, secret: right });
	// What waited for the code goes, since nobody will type it.
	expect(dropCode).toHaveBeenCalledTimes(1);
	dropCode.mockRejectedValue(new Error("the keystore"));
	expect(await proof()).toEqual({ ok: true, secret: right });
});

it.each([true, false])(
	"a server that says the account still signs in the old way gets nothing (signed in here with a derived value before: %s)",
	async (seen) => {
		if (seen) {
			await proof();
			await require("./device-records")
				.deviceRecords(
					{ baseUrl: BASE, email: EMAIL },
					{ store: require("@/lib/secure-store").secureStore },
				)
				.seen.set();
			signIn.mockClear();
		}
		mockAnswers.signIn = "old";
		expect(await proof()).toEqual({
			ok: false,
			reason: seen ? "protectionRefused" : "notMoved",
		});
		expect(signIn).not.toHaveBeenCalled();
	},
);

it("nothing is sent for somebody else, or when nobody says who is signed in", async () => {
	me.id = "user-2";
	expect(await proof()).toEqual({ ok: false, reason: "protectionRefused" });
	me = null as never;
	expect((await proof()).ok).toBe(false);
	expect(signIn).not.toHaveBeenCalled();
});
