import { toBase64Url } from "@retrospend/crypto";
import { describe, expect, it, vi } from "vitest";
import vectors from "../../../packages/crypto/vectors/keys.vectors.json";
import {
	accountIsKeyed,
	forgetKeyed,
	SignInSecretError,
	signInSecretFor,
} from "./sign-in-secret";

// Every derivation is a full Argon2id run (64 MiB, 3 passes), slow on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

// The second master vector: its auth key is a known answer from a generator
// that shares no code with the app (packages/crypto/scripts).
const MASTER = vectors.masters[1];
if (!MASTER) throw new Error("vector missing");
const VECTOR_KDF = {
	salt: toBase64Url(Uint8Array.from(Buffer.from(MASTER.salt, "hex"))),
	memoryKiB: MASTER.memoryKiB,
	passes: MASTER.passes,
};
const EXPECTED = toBase64Url(
	Uint8Array.from(Buffer.from(MASTER.authKey, "hex")),
);
const EMAIL = "Person@Example.com";

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});

function memoryStorage(initial: Record<string, string> = {}) {
	const map = new Map(Object.entries(initial));
	return {
		map,
		getItem: (k: string) => map.get(k) ?? null,
		setItem: (k: string, v: string) => void map.set(k, v),
		removeItem: (k: string) => void map.delete(k),
	};
}

function setup(answer: () => Response | Promise<Response>) {
	const fetch = vi.fn(async (..._args: Parameters<typeof globalThis.fetch>) =>
		answer(),
	);
	const storage = memoryStorage();
	const paint = vi.fn(async () => {});
	return {
		fetch,
		storage,
		paint,
		run: (
			password: string,
			options: { signedIn?: boolean; email?: string } = {},
		) =>
			signInSecretFor(options.email ?? EMAIL, password, {
				signedIn: options.signedIn,
				deps: { fetch: fetch as typeof globalThis.fetch, storage, paint },
			}),
	};
}

const failure = async (p: Promise<unknown>) => {
	try {
		await p;
	} catch (e) {
		return e instanceof SignInSecretError ? e.code : "other";
	}
	return "none";
};

describe("signInSecretFor", () => {
	it("sends the typed password for an account without keys", async () => {
		const t = setup(() => json({ kdf: null }));
		expect(await t.run("Plain-pw-1")).toBe("Plain-pw-1");
		expect(t.paint).not.toHaveBeenCalled();
		// The address goes lowercased in the body; the call is the public prelogin.
		const [url, init] = t.fetch.mock.calls[0] ?? [];
		expect(url).toBe("/api/v1/auth/prelogin");
		expect(JSON.parse(String(init?.body))).toEqual({
			email: "person@example.com",
		});
		expect(t.storage.map.size).toBe(0);
	});

	it("sends the vector's sign-in secret for a keyed account, after a paint", async () => {
		const t = setup(() => json({ kdf: VECTOR_KDF }));
		const secret = await t.run(MASTER.password);
		expect(secret).toBe(EXPECTED);
		expect(secret).not.toBe(MASTER.password);
		expect(t.paint).toHaveBeenCalledTimes(1);
	});

	it("takes the parameters from the keys route when signed in", async () => {
		const t = setup(() =>
			json({
				createdAt: "2026-11-16T00:00:00.000Z",
				version: 1,
				kdf: VECTOR_KDF,
			}),
		);
		expect(await t.run(MASTER.password, { signedIn: true })).toBe(EXPECTED);
		expect(t.fetch.mock.calls[0]?.[0]).toBe("/api/v1/me/protection/keys");
	});

	it("sends the typed password when the keys route says there are none", async () => {
		const t = setup(() => json({ title: "Not found" }, 404));
		expect(await t.run("Plain-pw-1", { signedIn: true })).toBe("Plain-pw-1");
	});

	it("is unavailable, never no keys, when the keys route answers a null kdf or the answer is not the expected shape", async () => {
		for (const [body, signedIn] of [
			[{ kdf: null }, true],
			[{}, true],
			[{}, false],
			[{ kdf: "keys" }, false],
		] as const) {
			const t = setup(() => json(body));
			expect(await failure(t.run("Plain-pw-1", { signedIn }))).toBe(
				"unavailable",
			);
		}
	});

	it("refuses every other strength before any derivation", async () => {
		for (const bad of [
			{ ...VECTOR_KDF, memoryKiB: 46 * 1024, passes: 1 },
			{ ...VECTOR_KDF, passes: 2 },
			{ ...VECTOR_KDF, memoryKiB: 128 * 1024 },
			{ ...VECTOR_KDF, passes: 0 },
		]) {
			const t = setup(() => json({ kdf: bad }));
			expect(await failure(t.run(MASTER.password))).toBe("params");
			expect(t.paint).not.toHaveBeenCalled();
		}
	});

	it("refuses a salt that is not 16 bytes", async () => {
		const t = setup(() => json({ kdf: { ...VECTOR_KDF, salt: "AAAA" } }));
		expect(await failure(t.run(MASTER.password))).toBe("unavailable");
	});

	it("refuses a null answer for an address it saw keyed", async () => {
		let keyed = true;
		const t = setup(() => json({ kdf: keyed ? VECTOR_KDF : null }));
		await t.run(MASTER.password);
		keyed = false;
		expect(await failure(t.run(MASTER.password))).toBe("downgrade");
		// The same address in another case is the same account.
		expect(
			await failure(t.run(MASTER.password, { email: "  person@example.COM " })),
		).toBe("downgrade");
		// Another address is unaffected.
		expect(await t.run("pw", { email: "other@example.com" })).toBe("pw");
	});

	it("refuses a network error and a server error for a recorded address", async () => {
		let mode: "keyed" | "network" | "500" | "404" = "keyed";
		const t = setup(() => {
			if (mode === "keyed") return json({ kdf: VECTOR_KDF });
			if (mode === "network") throw new TypeError("offline");
			if (mode === "404") return json({}, 404);
			return json({}, 500);
		});
		await t.run(MASTER.password);
		mode = "network";
		expect(await failure(t.run(MASTER.password))).toBe("unavailable");
		mode = "500";
		expect(await failure(t.run(MASTER.password))).toBe("unavailable");
		mode = "404";
		expect(await failure(t.run(MASTER.password))).toBe("downgrade");
	});

	it("falls back to the typed password only for an unrecorded address on a server with no prelogin route", async () => {
		const t = setup(() => json({}, 404));
		expect(await t.run("Plain-pw-1")).toBe("Plain-pw-1");
	});

	it("reports a rate limit as its own failure, never as a network error or a fallback", async () => {
		const t = setup(() => json({ title: "Too many requests" }, 429));
		expect(await failure(t.run("Plain-pw-1"))).toBe("rateLimited");
		expect(await failure(t.run("Plain-pw-1", { signedIn: true }))).toBe(
			"rateLimited",
		);
	});

	it("never falls back on an error, even for an unrecorded address", async () => {
		const t = setup(() => json({}, 500));
		expect(await failure(t.run("Plain-pw-1"))).toBe("unavailable");
		const malformed = setup(() => json({ kdf: { salt: 1 } }));
		expect(await failure(malformed.run("Plain-pw-1"))).toBe("unavailable");
	});

	it("signs in with the typed password again once the address is forgotten", async () => {
		let keyed = true;
		const t = setup(() => json({ kdf: keyed ? VECTOR_KDF : null }));
		await t.run(MASTER.password);
		keyed = false;
		expect(await failure(t.run("New-pw-1"))).toBe("downgrade");
		await forgetKeyed(EMAIL, { storage: t.storage });
		expect(t.storage.map.size).toBe(0);
		expect(await t.run("New-pw-1")).toBe("New-pw-1");
	});

	it("forgets only the address it is given", async () => {
		const t = setup(() => json({ kdf: VECTOR_KDF }));
		await t.run(MASTER.password);
		await t.run(MASTER.password, { email: "other@example.com" });
		await forgetKeyed("PERSON@example.com ", { storage: t.storage });
		expect(t.storage.map.size).toBe(1);
	});

	it("keeps the address out of storage", async () => {
		const t = setup(() => json({ kdf: VECTOR_KDF }));
		await t.run(MASTER.password);
		const [key, value] = [...t.storage.map][0] ?? [];
		expect(key).toMatch(/^rs\.keyed\.[0-9a-f]{64}$/);
		expect(value).toBe("1");
		expect(JSON.stringify([...t.storage.map])).not.toMatch(/person|example/i);
	});

	it("still derives when storage is blocked", async () => {
		const fetch = vi.fn(async () => json({ kdf: VECTOR_KDF }));
		const secret = await signInSecretFor(EMAIL, MASTER.password, {
			deps: {
				fetch: fetch as typeof globalThis.fetch,
				storage: {
					removeItem: () => {
						throw new Error("blocked");
					},
					getItem: () => {
						throw new Error("blocked");
					},
					setItem: () => {
						throw new Error("blocked");
					},
				},
				paint: async () => {},
			},
		});
		expect(secret).toBe(EXPECTED);
	});
});

// What every prompt in password-prompts.test.ts relies on: whatever the server
// does to a keyed account, the typed password is neither returned for sending
// nor sent in a request of its own.
describe("a keyed account's typed password", () => {
	const TYPED = MASTER.password;
	type Mode = { status: number; body: unknown } | "network";
	const states: [string, Mode][] = [
		["a null answer", { status: 200, body: { kdf: null } }],
		["a missing route", { status: 404, body: {} }],
		["a server error", { status: 500, body: {} }],
		["a rate limit", { status: 429, body: {} }],
		["a network error", "network"],
		["a body that is not a kdf", { status: 200, body: { kdf: { salt: 1 } } }],
		[
			"another strength",
			{ status: 200, body: { kdf: { ...VECTOR_KDF, memoryKiB: 1024 } } },
		],
		[
			"a short salt",
			{ status: 200, body: { kdf: { ...VECTOR_KDF, salt: "AAAA" } } },
		],
	];

	for (const signedIn of [false, true]) {
		it(`is never returned or sent, ${signedIn ? "signed in" : "signed out"}, in any server state`, async () => {
			const storage = memoryStorage();
			const sent: string[] = [];
			let mode: Mode = { status: 200, body: { kdf: VECTOR_KDF } };
			const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
				sent.push(JSON.stringify([init?.body, init?.headers]));
				if (mode === "network") throw new TypeError("offline");
				return json(mode.body, mode.status);
			});
			const run = () =>
				signInSecretFor(EMAIL, TYPED, {
					signedIn,
					deps: {
						fetch: fetch as unknown as typeof globalThis.fetch,
						storage,
						paint: async () => {},
					},
				});
			// The first keyed answer records the address.
			expect(await run()).toBe(EXPECTED);
			for (const [name, state] of states) {
				mode = state;
				const out = await run().then(
					(text) => text,
					(e: unknown) => (e instanceof SignInSecretError ? e.code : "other"),
				);
				expect(out, name).not.toBe(TYPED);
				expect(["downgrade", "unavailable", "params", "rateLimited"]).toContain(
					out,
				);
			}
			expect(sent.join("\n")).not.toContain(TYPED);
		});
	}
});

describe("accountIsKeyed", () => {
	const run = (answer: () => Response, storage = memoryStorage()) =>
		accountIsKeyed(EMAIL, {
			deps: {
				fetch: (async () => answer()) as typeof globalThis.fetch,
				storage,
			},
		});

	it("is true for an account the keys route knows, and false for one without keys", async () => {
		expect(await run(() => json({ kdf: VECTOR_KDF }))).toBe(true);
		expect(await run(() => json({}, 404))).toBe(false);
	});

	it("is true when the server says no keys for an address this browser saw keyed", async () => {
		const storage = memoryStorage();
		await run(() => json({ kdf: VECTOR_KDF }), storage);
		expect(await run(() => json({}, 404), storage)).toBe(true);
	});

	it("refuses to answer when the server cannot be asked", async () => {
		expect(
			await failure(run(() => json({}, 500)) as unknown as Promise<unknown>),
		).toBe("unavailable");
		expect(
			await failure(run(() => json({}, 429)) as unknown as Promise<unknown>),
		).toBe("rateLimited");
	});
});
