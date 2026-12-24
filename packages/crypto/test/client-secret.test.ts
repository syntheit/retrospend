// The shared sign-in secret flow (src/client/secret.ts) against fake ports,
// with the F3 key vectors: the second master vector's
// auth key is a known answer from a generator that shares no code
// with the package. The web and the phone run these same functions; their own
// tests cover only how each fills in the ports.
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
	fromHex,
	type Primitives,
	parseCredentialText,
	toBase64Url,
} from "../src";
import {
	accountIsKeyed,
	deriveSignInSecret,
	type FlowPorts,
	type Kdf,
	KeyFlowError,
	type LookupAnswer,
	makeCredential,
	recordSignedIn,
	signInSecretFor,
} from "../src/client";
import { createWebPrimitives } from "../src/web";
import vectors from "../vectors/keys.vectors.json";
import { fakeRecords } from "./fake-records";

// Every derivation is a full Argon2id run (64 MiB, 3 passes), slow on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

const MASTER = vectors.masters[1];
if (!MASTER) throw new Error("vector missing");
const KDF: Kdf = {
	salt: toBase64Url(fromHex(MASTER.salt)),
	memoryKiB: MASTER.memoryKiB,
	passes: MASTER.passes,
};
const OTHER_SALT = toBase64Url(new Uint8Array(16).fill(9));
const EXPECTED = toBase64Url(fromHex(MASTER.authKey));
const TYPED = MASTER.password;
const MOVED = { signIn: "argon2id", kdf: KDF };
const OLD = { signIn: "old", kdf: null };

let p: Primitives;
beforeAll(async () => {
	p = await createWebPrimitives();
});

function rig(
	over: {
		prelogin?: unknown;
		keys?: unknown;
		lookupError?: KeyFlowError;
		start?: Parameters<typeof fakeRecords>[0];
		primitives?: Primitives;
	} = {},
) {
	const answer = (body: unknown) => async (): Promise<LookupAnswer> => {
		if (over.lookupError) throw over.lookupError;
		return body === 404 ? { missing: true } : { body };
	};
	const records = fakeRecords(over.start);
	const ports = {
		primitives: vi.fn(async () => over.primitives ?? p),
		paint: vi.fn(async () => {}),
		prelogin: vi.fn(answer("prelogin" in over ? over.prelogin : MOVED)),
		lookup: vi.fn(answer("keys" in over ? over.keys : { kdf: KDF })),
		records,
	} satisfies FlowPorts;
	return { ports, records };
}

const codeOf = async (promise: Promise<unknown>) => {
	try {
		await promise;
	} catch (e) {
		return e instanceof KeyFlowError ? e.code : `other:${String(e)}`;
	}
	return "none";
};

describe("signInSecretFor", () => {
	it("derives the vector's sign-in secret after a paint, and asks prelogin only", async () => {
		const { ports } = rig();
		expect(await signInSecretFor(ports, TYPED)).toMatchObject({
			form: "secret",
			secret: EXPECTED,
		});
		expect(ports.paint).toHaveBeenCalledTimes(1);
		expect(ports.lookup).not.toHaveBeenCalled();
	});

	it("says old for an account that has not moved, and hands back nothing else", async () => {
		const { ports } = rig({ prelogin: OLD });
		expect(await signInSecretFor(ports, TYPED)).toEqual({ form: "old" });
		expect(ports.primitives).not.toHaveBeenCalled();
	});

	it("writes nothing on an answer: only a sign-in that succeeded does", async () => {
		const { ports, records } = rig();
		const answer = await signInSecretFor(ports, TYPED);
		expect(records.state).toEqual({ seen: false, keys: null });
		if (answer.form === "secret") await answer.accepted();
		expect(records.state).toEqual({ seen: true, keys: null });
	});

	it("an address tried before it had an account is not refused afterward, whatever that account is", async () => {
		const { ports, records } = rig();
		// A made-up salt, and the sign-in with it fails: nothing is remembered.
		await signInSecretFor(ports, TYPED);
		ports.prelogin.mockResolvedValue({ body: OLD });
		expect(await signInSecretFor(ports, TYPED)).toEqual({ form: "old" });
		expect(records.seen.set).not.toHaveBeenCalled();
	});

	it("refuses old for an address seen on Argon2id", async () => {
		const { ports } = rig({ prelogin: OLD, start: { seen: true } });
		expect(await codeOf(signInSecretFor(ports, TYPED))).toBe("downgrade");
	});

	it("does not refuse old for a record of keys alone, the old kind or the new", async () => {
		for (const keys of ["1", KDF.salt]) {
			const { ports } = rig({ prelogin: OLD, start: { keys } });
			expect(await signInSecretFor(ports, TYPED)).toEqual({ form: "old" });
		}
	});

	it("refuses every other strength and salt before the library loads or anything is derived", async () => {
		for (const [bad, code] of [
			[{ ...KDF, memoryKiB: 46 * 1024, passes: 1 }, "params"],
			[{ ...KDF, passes: 2 }, "params"],
			[{ ...KDF, memoryKiB: 128 * 1024 }, "params"],
			[{ ...KDF, passes: 0 }, "params"],
			[{ ...KDF, salt: "AAAA" }, "malformed"],
		] as const) {
			const { ports } = rig({ prelogin: { signIn: "argon2id", kdf: bad } });
			expect(await codeOf(signInSecretFor(ports, TYPED))).toBe(code);
			expect(ports.primitives).not.toHaveBeenCalled();
			expect(ports.paint).not.toHaveBeenCalled();
		}
	});

	it("calls the server too old for a missing route and any answer it does not know", async () => {
		for (const prelogin of [
			404,
			null,
			"old",
			{},
			{ kdf: null },
			{ signIn: "argon2id", kdf: null },
			{ signIn: "OLD", kdf: null },
			{ signIn: ["old"], kdf: null },
			{ signIn: "argon2id", kdf: "keys" },
			{ signIn: "argon2id", kdf: { ...KDF, salt: 7 } },
			{ signIn: "argon2id", kdf: { ...KDF, passes: 1.5 } },
			{ signIn: "argon2id", kdf: { ...KDF, memoryKiB: "9" } },
		])
			for (const seen of [false, true]) {
				const { ports } = rig({ prelogin, start: { seen } });
				expect(await codeOf(signInSecretFor(ports, TYPED))).toBe(
					"serverTooOld",
				);
				expect(ports.primitives).not.toHaveBeenCalled();
			}
	});

	it("passes on a rate limit and an error with the code it got, seen or not", async () => {
		for (const code of ["rateLimited", "unavailable"] as const)
			for (const seen of [false, true]) {
				const { ports } = rig({
					lookupError: new KeyFlowError(code),
					start: { seen },
				});
				expect(await codeOf(signInSecretFor(ports, TYPED))).toBe(code);
			}
	});

	it("stops before asking the server when the record cannot be read", async () => {
		const { ports, records } = rig({ prelogin: OLD });
		records.seen.has.mockRejectedValue(new Error("locked"));
		expect(await codeOf(signInSecretFor(ports, TYPED))).toBe("unreadable");
		expect(ports.prelogin).not.toHaveBeenCalled();
	});
});

// Slice test 1 for the core: a server that answers anything gets one derived
// value at our strength, or nothing. Every port is watched, and so is what the
// caller gets back.
describe("a lying server", () => {
	const forms = (text: string) => {
		const buffer = Buffer.from(text, "utf8");
		return [
			text,
			encodeURIComponent(text),
			buffer.toString("base64"),
			buffer.toString("base64url"),
			buffer.toString("hex"),
		];
	};
	const answers: unknown[] = [
		OLD,
		MOVED,
		404,
		null,
		{},
		{ kdf: null },
		{ signIn: "argon2id", kdf: null },
		{ signIn: "old" },
		{ signIn: "old", kdf: KDF },
		{ signIn: "typed", kdf: null },
		{ signIn: "argon2id", kdf: { ...KDF, memoryKiB: 8, passes: 1 } },
		{ signIn: "argon2id", kdf: { ...KDF, memoryKiB: 1 << 20, passes: 9 } },
		{ signIn: "argon2id", kdf: { ...KDF, salt: "" } },
	];
	const failures = ["rateLimited", "unavailable", "serverError"] as const;

	it("never gets the typed text through the core, in any encoding", async () => {
		const cases = [
			...answers.map((prelogin) => rig({ prelogin })),
			...failures.map((c) => rig({ lookupError: new KeyFlowError(c) })),
		];
		for (const { ports, records } of cases) {
			const out = await signInSecretFor(ports, TYPED).catch((e: unknown) => e);
			const seen = JSON.stringify([
				out,
				out instanceof Error ? [out.message, out.stack] : null,
				ports.prelogin.mock.calls,
				ports.lookup.mock.calls,
				ports.paint.mock.calls,
				records.seen.set.mock.calls,
				records.keys.set.mock.calls,
			]);
			for (const form of forms(TYPED)) expect(seen).not.toContain(form);
		}
	});
});

describe("recordSignedIn", () => {
	it("drops a key set recorded with another salt: the account was reset or rotated elsewhere", async () => {
		const records = fakeRecords({ keys: OTHER_SALT });
		await recordSignedIn(records, KDF.salt);
		expect(records.state).toEqual({ seen: true, keys: null });
	});

	it("keeps the key set of this salt, and leaves an old kind of record alone", async () => {
		for (const keys of [KDF.salt, "1"]) {
			const records = fakeRecords({ keys });
			await recordSignedIn(records, KDF.salt);
			expect(records.state).toEqual({ seen: true, keys });
		}
	});

	it("says so when a record cannot be written", async () => {
		const records = fakeRecords();
		records.seen.set.mockRejectedValue(new Error("full"));
		expect(await codeOf(recordSignedIn(records, KDF.salt))).toBe("unreadable");
	});
});

describe("makeCredential", () => {
	const ports = (q: Primitives = p) => ({ primitives: async () => q });

	it("makes a text that signs in with the same password: accents, spaces at the ends and 255 characters", async () => {
		const long = ` Ñandú é 1${"ü".repeat(244)} `;
		expect(long).toHaveLength(255);
		for (const password of [` Contraseña ágil 1 `, long]) {
			const made = await makeCredential(ports(), password);
			const sent = parseCredentialText(made.text);
			expect(sent?.secret).toBe(made.secret);
			expect(sent?.kdf.salt).toBe(made.salt);
			const { ports: signIn } = rig({
				prelogin: { signIn: "argon2id", kdf: sent?.kdf },
			});
			expect(await signInSecretFor(signIn, password)).toMatchObject({
				secret: made.secret,
			});
			expect(await signInSecretFor(signIn, password.trim())).not.toMatchObject({
				secret: made.secret,
			});
		}
	});

	it("takes a fresh salt every time", async () => {
		const [a, b] = [
			await makeCredential(ports(), TYPED),
			await makeCredential(ports(), TYPED),
		];
		expect(a.salt).not.toBe(b.salt);
	});

	it("refuses a device that derives two answers", async () => {
		let runs = 0;
		const flaky: Primitives = {
			...p,
			argon2id: (...a) => {
				const out = p.argon2id(...a);
				if (++runs === 2) out[0] = (out[0] ?? 0) ^ 1;
				return out;
			},
		};
		expect(await codeOf(makeCredential(ports(flaky), TYPED))).toBe("malformed");
	});
});

describe("deriveSignInSecret", () => {
	/** The 32-byte keys a derivation makes, watched. */
	function watched(shortAuthKey = false) {
		const kept: Uint8Array[] = [];
		let derives = 0;
		const q: Primitives = {
			...p,
			argon2id: (...a) => {
				const out = p.argon2id(...a);
				kept.push(out);
				return out;
			},
			kdfDerive: (...a) => {
				const full = p.kdfDerive(...a);
				// A 31-byte auth key: every key exists when the secret is refused.
				const out = shortAuthKey && ++derives === 1 ? full.slice(0, 31) : full;
				kept.push(out);
				return out;
			},
		};
		return { q, kept };
	}

	it("wipes the master key and both subkeys after a derive", async () => {
		const w = watched();
		const secret = await deriveSignInSecret(
			{ primitives: async () => w.q },
			MASTER.password,
			KDF,
		);
		expect(secret).toBe(EXPECTED);
		expect(w.kept).toHaveLength(3);
		expect(w.kept.every((b) => b.every((x) => x === 0))).toBe(true);
	});

	it("wipes what it made when a step fails part way", async () => {
		// The secret is refused for the short auth key, after all three keys exist.
		const w = watched(true);
		expect(
			await codeOf(
				deriveSignInSecret(
					{ primitives: async () => w.q },
					MASTER.password,
					KDF,
				),
			),
		).toBe("malformed");
		expect(w.kept).toHaveLength(3);
		expect(w.kept.every((b) => b.every((x) => x === 0))).toBe(true);
	});
});

describe("accountIsKeyed", () => {
	it("is true from the record without asking the server, even when the server now says no keys", async () => {
		const { ports } = rig({ keys: 404, start: { keys: KDF.salt } });
		expect(await accountIsKeyed(ports)).toBe(true);
		expect(ports.lookup).not.toHaveBeenCalled();
	});

	it("is not what being seen on Argon2id means", async () => {
		const { ports, records } = rig({ keys: 404, start: { seen: true } });
		expect(await accountIsKeyed(ports)).toBe(false);
		expect(records.state.keys).toBeNull();
	});

	it("asks the server for the old kind of record, and replaces it when there are keys", async () => {
		const none = rig({ keys: 404, start: { keys: "1" } });
		expect(await accountIsKeyed(none.ports)).toBe(false);
		const keyed = rig({ start: { keys: "1" } });
		expect(await accountIsKeyed(keyed.ports)).toBe(true);
		expect(keyed.records.state.keys).toBe(KDF.salt);
	});

	it("records the set when the server names one, and nothing when it says none", async () => {
		const keyed = rig();
		expect(await accountIsKeyed(keyed.ports)).toBe(true);
		expect(keyed.records.state).toEqual({ seen: false, keys: KDF.salt });
		const none = rig({ keys: 404 });
		expect(await accountIsKeyed(none.ports)).toBe(false);
		expect(none.records.state.keys).toBeNull();
	});

	it("cannot tell from an answer of another shape, an error or a record it cannot read", async () => {
		for (const keys of [null, "keys", {}, { kdf: null }, { kdf: { salt: 7 } }])
			expect(await codeOf(accountIsKeyed(rig({ keys }).ports))).toBe(
				"unavailable",
			);
		expect(
			await codeOf(
				accountIsKeyed(
					rig({ lookupError: new KeyFlowError("rateLimited") }).ports,
				),
			),
		).toBe("rateLimited");
		const { ports, records } = rig();
		records.keys.get.mockRejectedValue(new Error("locked"));
		expect(await codeOf(accountIsKeyed(ports))).toBe("unreadable");
	});
});
