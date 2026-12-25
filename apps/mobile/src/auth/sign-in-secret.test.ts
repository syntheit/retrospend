// The password-to-sign-in-secret helper, with the F3 key vectors. Jest cannot
// load the native module, so react-native-libsodium is replaced by libsodium.js
// (same API), as in test/crypto-vectors.test.ts. The Argon2id here is not the
// JSI build: run a real sign-in on a phone before relying on it.
import type { PreloginKdf } from "@retrospend/api-contract";
import { type Primitives, parseCredentialText } from "@retrospend/crypto";
import { deriveSignInSecret } from "@retrospend/crypto/client";
import { loadWebSodium } from "@retrospend/crypto/web";
import type { KdfLookup, SecretDeps } from "./sign-in-secret";

// Every derivation is a full Argon2id run (64 MiB, 3 passes).
jest.setTimeout(60_000);

// The contract's runtime is ESM, so these tests get the real password rules
// file (it imports nothing) in its place.
jest.mock("@retrospend/api-contract", () =>
	jest.requireActual(
		"../../../../packages/api-contract/src/account/password-rules",
	),
);

type Helper = typeof import("./sign-in-secret");
let h: Helper;
let r: typeof import("./device-records");
let p: Primitives;

beforeAll(async () => {
	const sodium = await loadWebSodium();
	jest.doMock("react-native-libsodium", () => ({ ...sodium }));
	h = require("./sign-in-secret") as Helper;
	r = require("./device-records");
	p = await require("@/crypto/native").getPrimitives();
});

// keys.vectors.json "fullwidth and decomposed letters, emoji": salt a0..af,
// 64 MiB, 3 passes. The secret is the vector's auth key 8c17402b...ddcd as
// unpadded base64url, written out by hand with python.
const PASSWORD = "Ｐａss wörd 😀";
const KDF: PreloginKdf = {
	salt: "oKGio6SlpqeoqaqrrK2urw",
	memoryKiB: 65536,
	passes: 3,
};
const SECRET = "jBdAK2gkNbbIA3JNIN7FjVe-En4kZabfQFiy6I9J3c0";
const BASE = "https://retrospend.app";
const EMAIL = "Ana.Smith@Example.com";

function memory() {
	const items = new Map<string, string>();
	const store: SecretDeps["store"] = {
		getItemAsync: async (k) => items.get(k) ?? null,
		setItemAsync: async (k, v) => {
			items.set(k, v);
		},
		deleteItemAsync: async (k) => {
			items.delete(k);
		},
	};
	return {
		items,
		deps: (): SecretDeps => ({
			store,
			primitives: async () => p,
			protection: async () => "unprotected",
		}),
	};
}

const status = (n: number) => Object.assign(new Error("x"), { status: n });
const MOVED = { signIn: "argon2id", kdf: KDF };
const OLD = { signIn: "old", kdf: null };
const USER_ID = "user-1";

const resolve = (
	deps: SecretDeps,
	prelogin: KdfLookup,
	over: { baseUrl?: string; email?: string } = {},
) =>
	h.resolveSignInSecret(
		{ baseUrl: BASE, email: EMAIL, password: PASSWORD, prelogin, ...over },
		deps,
	);
/** A phone where a sign-in to this account succeeded. */
async function seen() {
	const m = memory();
	const answer = await resolve(m.deps(), async () => MOVED);
	if (!answer.ok) throw new Error(answer.reason);
	await answer.accepted();
	return m;
}

// What leaves the phone, for every answer and every screen, is
// test/lying-server.test.tsx and test/sign-in-journeys.test.tsx.
describe("resolveSignInSecret", () => {
	it("derives the vector's sign-in secret, and records the account only once it was accepted", async () => {
		const m = memory();
		const answer = await resolve(m.deps(), async () => MOVED);
		expect(answer).toMatchObject({ ok: true, secret: SECRET });
		expect(m.items.size).toBe(0);
		if (answer.ok) await answer.accepted();
		expect([...m.items]).toEqual([
			[expect.stringMatching(/^retrospend_argon2id_[0-9a-f]{32}$/), "1"],
			[
				expect.stringMatching(/^retrospend_argon2id_session_[0-9a-f]{32}$/),
				"1",
			],
		]);
	});

	it("loads no library for an answer it refuses", async () => {
		const primitives = jest.fn(async () => p);
		for (const [body, reason] of [
			[OLD, "notMoved"],
			[{ kdf: null }, "serverTooOld"],
			[{ kdf: { ...KDF, passes: 2 } }, "protectionRefused"],
			[{ kdf: { ...KDF, salt: "AAAA" } }, "protectionRefused"],
		] as const) {
			const m = memory();
			const deps = { ...m.deps(), primitives };
			expect(await resolve(deps, async () => body)).toEqual({
				ok: false,
				reason,
			});
			expect(m.items.size).toBe(0);
		}
		expect(primitives).not.toHaveBeenCalled();
	});

	it("words a refused or lost request: a missing route, a rate limit, no answer", async () => {
		for (const [error, reason] of [
			[status(404), "serverTooOld"],
			[status(429), "rateLimited"],
			[status(500), "network"],
			[new TypeError("Network request failed"), "network"],
		] as const)
			for (const m of [memory(), await seen()])
				expect(
					await resolve(m.deps(), async () => {
						throw error;
					}),
				).toEqual({ ok: false, reason });
	});

	it("refuses old for an account this phone signed in to, on that server only", async () => {
		const m = await seen();
		const old = async () => OLD;
		const refused = { ok: false, reason: "protectionRefused" };
		expect(await resolve(m.deps(), old)).toEqual(refused);
		expect(
			await resolve(m.deps(), old, { email: ` ${EMAIL.toLowerCase()} ` }),
		).toEqual(refused);
		for (const other of [
			{ baseUrl: "https://other.example" },
			{ email: "bo@example.com" },
		])
			expect(await resolve(m.deps(), old, other)).toEqual({
				ok: false,
				reason: "notMoved",
			});
	});

	it("asks nothing when the keystore cannot be read", async () => {
		const m = memory();
		const store = {
			...m.deps().store,
			getItemAsync: async () => {
				throw new Error("locked");
			},
		};
		const prelogin = jest.fn(async () => MOVED);
		expect(await resolve({ ...m.deps(), store }, prelogin)).toEqual({
			ok: false,
			reason: "unknown",
		});
		expect(prelogin).not.toHaveBeenCalled();
	});
});

describe("withDerivedSecret", () => {
	it("passes exactly that secret on while it runs, and derives from it before and after", async () => {
		const m = memory();
		const prelogin = jest.fn(async () => MOVED);
		const go = (password: string) =>
			h.resolveSignInSecret(
				{ baseUrl: BASE, email: EMAIL, password, prelogin },
				m.deps(),
			);
		const inside = await h.withDerivedSecret(SECRET, async () => [
			await go(SECRET),
			await go(PASSWORD),
		]);
		expect(inside.map((a) => a.ok && a.secret)).toEqual([SECRET, SECRET]);
		// Only the typed one was asked about and derived.
		expect(prelogin).toHaveBeenCalledTimes(1);
		const after = await go(SECRET);
		expect(after.ok && after.secret).not.toBe(SECRET);
	});
});

describe("newPasswordText", () => {
	it("refuses a password that breaks the rules before anything is derived", async () => {
		const primitives = jest.fn(async () => p);
		expect(await h.newPasswordText("short1A", { primitives })).toEqual({
			ok: false,
			reason: "weakPassword",
		});
		expect(primitives).not.toHaveBeenCalled();
	});

	it("gives a credential text of the password with a fresh salt each time", async () => {
		const deps = { primitives: async () => p };
		const texts = [
			await h.newPasswordText("Abcdefg1", deps),
			await h.newPasswordText("Abcdefg1", deps),
		].map((made) => (made.ok ? parseCredentialText(made.text) : null));
		expect(texts[0]?.kdf.salt).not.toBe(texts[1]?.kdf.salt);
		expect(texts[0]?.secret).toBe(
			await deriveSignInSecret(
				deps,
				"Abcdefg1",
				texts[0]?.kdf ?? { salt: "", memoryKiB: 0, passes: 0 },
			),
		);
	});
});

describe("isKeyedAccount", () => {
	const ask = (deps: SecretDeps, lookup: KdfLookup) =>
		h.isKeyedAccount({ baseUrl: BASE, userId: USER_ID, lookup }, deps);

	it("is true and recorded when the keys route says so, and then without asking", async () => {
		const m = memory();
		expect(await ask(m.deps(), async () => ({ kdf: KDF }))).toBe(true);
		expect([...m.items]).toEqual([
			[expect.stringMatching(/^retrospend_keyset_[0-9a-f]{32}$/), KDF.salt],
		]);
		const lookup = jest.fn();
		expect(await ask(m.deps(), lookup)).toBe(true);
		expect(lookup).not.toHaveBeenCalled();
	});

	it("is false for a 404, for a phone that signed in and for one with an earlier build's record too", async () => {
		const none = async () => {
			throw status(404);
		};
		const m = await seen();
		expect(await ask(m.deps(), none)).toBe(false);
		await r
			.deviceRecords({ baseUrl: BASE, userId: USER_ID }, m.deps())
			.keys.set("1");
		expect(await ask(m.deps(), none)).toBe(false);
	});

	it("is true without asking while the account is protected or that cannot be told", async () => {
		const lookup = jest.fn();
		for (const state of ["protected", "unknown"] as const)
			expect(
				await ask(
					{ ...memory().deps(), protection: async () => state },
					lookup,
				),
			).toBe(true);
		expect(lookup).not.toHaveBeenCalled();
	});

	it("throws for an error or an answer of another shape, and records nothing", async () => {
		const m = memory();
		for (const body of [null, {}, { kdf: null }, { kdf: "keys" }])
			await expect(ask(m.deps(), async () => body)).rejects.toMatchObject({
				code: "unavailable",
			});
		await expect(
			ask(m.deps(), async () => {
				throw status(500);
			}),
		).rejects.toMatchObject({ code: "unavailable" });
		expect(m.items.size).toBe(0);
	});
});

describe("the record of the key set", () => {
	const account = { baseUrl: BASE, email: EMAIL, userId: USER_ID };
	const kept = async (protection: SecretDeps["protection"]) => {
		const m = memory();
		const deps = { ...m.deps(), protection };
		const records = r.deviceRecords(account, deps);
		await records.keys.set(KDF.salt);
		await records.keys.forget();
		await records.keys.forget();
		return { salt: await records.keys.get(), items: m.items };
	};

	it("outlives another salt while protection is on or cannot be told, and goes when it is off", async () => {
		const asked = jest.fn(async () => "protected" as const);
		expect((await kept(asked)).salt).toBe(KDF.salt);
		expect(asked).toHaveBeenCalledWith(`${BASE}|${USER_ID}`);
		expect((await kept(async () => "unknown")).salt).toBe(KDF.salt);
		const off = await kept(async () => "unprotected");
		expect(off.salt).toBeNull();
		expect(off.items.size).toBe(0);
	});

	it("is another account's for nobody: a sign-in finds it only once the server said whose it is", async () => {
		const m = memory();
		const { keys } = r.deviceRecords(account, m.deps());
		await keys.set(KDF.salt);
		const signIn = r.deviceRecords({ baseUrl: BASE, email: EMAIL }, m.deps());
		await signIn.keys.forget();
		expect(await signIn.keys.get()).toBeNull();
		expect(await keys.get()).toBe(KDF.salt);
		signIn.belongsTo(USER_ID);
		await signIn.keys.forget();
		expect(await keys.get()).toBeNull();
	});

	it("is found whatever address the account has now", async () => {
		const m = await seen();
		await r.deviceRecords(account, m.deps()).keys.set(KDF.salt);
		const other = r.deviceRecords(
			{ ...account, email: "someone.else@example.com" },
			m.deps(),
		);
		expect(await other.keys.get()).toBe(KDF.salt);
		expect(await other.seen.has()).toBe(true);
	});

	it("is not touched by protection being off as long as every sign-in used its salt", async () => {
		const m = memory();
		const deps = {
			...m.deps(),
			protection: async () => "unprotected" as const,
		};
		const { keys } = r.deviceRecords(account, deps);
		await keys.set(KDF.salt);
		expect(await keys.get()).toBe(KDF.salt);
	});

	it("goes with the person's own turn-off, and everything with the account", async () => {
		const m = await seen();
		const { store } = m.deps();
		const { keys } = r.deviceRecords(account, m.deps());
		await keys.set(KDF.salt);
		await r.forgetKeySet(account, store);
		expect([...m.items.keys()].join()).not.toContain("keyset");
		expect(m.items.size).toBe(2);
		await keys.set(KDF.salt);
		await r.forgetAccount(
			{ ...account, email: ` ${EMAIL.toUpperCase()}` },
			store,
		);
		expect(m.items.size).toBe(0);
	});

	it("holds no raw email, no host and only keystore-safe characters", async () => {
		const m = await seen();
		await r.deviceRecords(account, m.deps()).keys.set(KDF.salt);
		expect(m.items.size).toBe(3);
		for (const name of m.items.keys()) {
			expect(name).toMatch(/^[\w.-]+$/);
			expect(name).not.toMatch(/ana|smith|example|retrospend\.app/i);
		}
	});
});
