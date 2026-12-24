import { toBase64Url } from "@retrospend/crypto";
import { describe, expect, it, vi } from "vitest";
import vectors from "../../../packages/crypto/vectors/keys.vectors.json";
import { deviceRecords, forgetAddress } from "./device-records";
import {
	accountIsKeyed,
	SignInSecretError,
	signInSecretFor,
} from "./sign-in-secret";

// The web's side of asking what to sign in with: the routes, the words of each
// failure and this browser's records. What the answers mean is the core's
// (packages/crypto/test/client-secret.test.ts); what the forms do with them is
// password.test.ts.

// Every derivation is a full Argon2id run (64 MiB, 3 passes), slow on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

const MASTER = vectors.masters[1];
if (!MASTER) throw new Error("vector missing");
const KDF = {
	salt: toBase64Url(Uint8Array.from(Buffer.from(MASTER.salt, "hex"))),
	memoryKiB: MASTER.memoryKiB,
	passes: MASTER.passes,
};
const EXPECTED = toBase64Url(
	Uint8Array.from(Buffer.from(MASTER.authKey, "hex")),
);
const TYPED = MASTER.password;
const MOVED = { signIn: "argon2id", kdf: KDF };
const OLD = { signIn: "old", kdf: null };
const EMAIL = "Person@Example.com";

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});

function memoryStorage() {
	const map = new Map<string, string>();
	return {
		map,
		getItem: (k: string) => map.get(k) ?? null,
		setItem: (k: string, v: string) => void map.set(k, v),
		removeItem: (k: string) => void map.delete(k),
	};
}

function setup(answer: () => Response) {
	const fetch = vi.fn(async (..._args: Parameters<typeof globalThis.fetch>) =>
		answer(),
	);
	const storage = memoryStorage();
	const deps = {
		fetch: fetch as typeof globalThis.fetch,
		storage,
		paint: async () => {},
	};
	return {
		fetch,
		storage,
		run: (password = TYPED, email = EMAIL) =>
			signInSecretFor(email, password, { deps }),
		keyed: () => accountIsKeyed(EMAIL, { deps }),
	};
}

const failure = (run: Promise<unknown>) =>
	run.then(
		() => "none",
		(e: unknown) => (e instanceof SignInSecretError ? e.code : "other"),
	);

describe("signInSecretFor", () => {
	it("asks prelogin with the lowercased address and derives the vector's secret", async () => {
		const t = setup(() => json(MOVED));
		expect(await t.run()).toMatchObject({ form: "secret", secret: EXPECTED });
		expect(t.fetch).toHaveBeenCalledTimes(1);
		const [url, init] = t.fetch.mock.calls[0] ?? [];
		expect(url).toBe("/api/v1/auth/prelogin");
		expect(JSON.parse(String(init?.body))).toEqual({
			email: "person@example.com",
		});
	});

	it("says old for an account that has not moved", async () => {
		expect(await setup(() => json(OLD)).run()).toEqual({ form: "old" });
	});

	it("words each failure, and never falls back", async () => {
		for (const [answer, code] of [
			[() => json({}, 404), "unavailable"],
			[() => json({}, 500), "unavailable"],
			[() => json({}, 429), "rateLimited"],
			[() => json({ kdf: null }), "unavailable"],
			[() => new Response("<html>"), "unavailable"],
			[() => json({ ...MOVED, kdf: { ...KDF, memoryKiB: 1024 } }), "params"],
			[() => json({ ...MOVED, kdf: { ...KDF, salt: "AAAA" } }), "unavailable"],
			[
				() => {
					throw new TypeError("offline");
				},
				"unavailable",
			],
		] as [() => Response, string][])
			expect(await failure(setup(answer).run())).toBe(code);
	});

	it("still derives when storage is blocked", async () => {
		const blocked = () => {
			throw new Error("blocked");
		};
		const answer = await signInSecretFor(EMAIL, MASTER.password, {
			deps: {
				fetch: (async () => json(MOVED)) as typeof globalThis.fetch,
				storage: { getItem: blocked, setItem: blocked, removeItem: blocked },
				paint: async () => {},
			},
		});
		expect(answer).toMatchObject({ form: "secret", secret: EXPECTED });
		if (answer.form === "secret") await answer.accepted();
	});
});

describe("this browser's records", () => {
	it("are two names, under a hash of the address in any case", async () => {
		const storage = memoryStorage();
		const mine = deviceRecords(storage, " person@example.COM ");
		await mine.seen.set();
		await mine.keys.set(KDF.salt);
		const names = [...storage.map.keys()].sort();
		expect(names[0]).toMatch(/^rs\.argon2id\.[0-9a-f]{64}$/);
		expect(names[1]).toMatch(/^rs\.keyed\.[0-9a-f]{64}$/);
		expect(names[0]?.slice(-64)).toBe(names[1]?.slice(-64));
		const same = deviceRecords(storage, EMAIL);
		expect(await same.seen.has()).toBe(true);
		expect(await same.keys.get()).toBe(KDF.salt);
		const other = deviceRecords(storage, "other@example.com");
		expect(await other.seen.has()).toBe(false);
		expect(await other.keys.get()).toBeNull();
	});

	it("refuse old for an address seen on Argon2id, and a record of keys alone does not", async () => {
		const t = setup(() => json(OLD));
		await deviceRecords(t.storage, EMAIL).keys.set("1");
		expect(await t.run()).toEqual({ form: "old" });
		await deviceRecords(t.storage, EMAIL).seen.set();
		expect(await failure(t.run())).toBe("downgrade");
		expect(await t.run("x", "other@example.com")).toEqual({ form: "old" });
	});

	it("are both gone once the account is deleted, for this address only", async () => {
		const storage = memoryStorage();
		for (const email of [EMAIL, "other@example.com"]) {
			await deviceRecords(storage, email).seen.set();
			await deviceRecords(storage, email).keys.set(KDF.salt);
		}
		await forgetAddress(EMAIL, storage);
		expect(storage.map.size).toBe(2);
		expect(await deviceRecords(storage, EMAIL).seen.has()).toBe(false);
	});
});

describe("accountIsKeyed", () => {
	it("asks the keys route, and records the set it names", async () => {
		const keyed = setup(() => json({ version: 1, kdf: KDF }));
		expect(await keyed.keyed()).toBe(true);
		expect(keyed.fetch.mock.calls[0]?.[0]).toBe("/api/v1/me/protection/keys");
		expect([...keyed.storage.map.values()]).toEqual([KDF.salt]);
		const none = setup(() => json({}, 404));
		expect(await none.keyed()).toBe(false);
		expect(none.storage.map.size).toBe(0);
	});

	it("refuses to answer when the server cannot be asked", async () => {
		expect(await failure(setup(() => json({}, 500)).keyed())).toBe(
			"unavailable",
		);
		expect(await failure(setup(() => json({}, 429)).keyed())).toBe(
			"rateLimited",
		);
	});
});
