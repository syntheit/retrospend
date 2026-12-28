// Turning on protection on the phone: what the typed API client is called
// with (the body, the Idempotency-Key, the read-back), signing in again for an
// old session, the words each refusal gets, and the keystore record. The flow
// itself (checks before sending, the digest, the words, the wiping) is
// packages/crypto/test/client-enable-flow.test.ts; this file runs it through
// the phone's ports with cheaper Argon2id parameters than the real ones. Jest
// cannot load the native module, so react-native-libsodium is libsodium.js
// (same API); the native Argon2id needs a run on a phone.
import {
	ARGON2_DEFAULT,
	fromBase64Url,
	type Primitives,
	recoveryWrapDigest,
	toBase64Url,
} from "@retrospend/crypto";
import {
	deriveSignInSecret,
	failureCode,
	isFinalFailure,
} from "@retrospend/crypto/client";
import { loadWebSodium } from "@retrospend/crypto/web";
import type { SignInStep } from "./auth-api";
import type { PhoneEnableInput, SignInAgain } from "./enable";

// The contract's runtime is ESM, so the real password rules file (it imports
// nothing) stands in for it.
jest.mock("@retrospend/api-contract", () =>
	jest.requireActual(
		"../../../../packages/api-contract/src/account/password-rules",
	),
);
jest.mock("@/data/ids", () => ({
	newClientId: (() => {
		let n = 0;
		return () => `client-${++n}`;
	})(),
}));

type Enable = typeof import("./enable");
let h: Enable;
let real: Primitives;

jest.setTimeout(120_000);

beforeAll(async () => {
	const sodium = await loadWebSodium();
	jest.doMock("react-native-libsodium", () => ({ ...sodium }));
	h = require("./enable") as Enable;
	real = await require("@/crypto/native").getPrimitives();
	oldSecret = await deriveSignInSecret(
		{ primitives: async () => real },
		OLD,
		NOW,
	);
});

const USER = "0b1f2e3d-4c5b-4a69-8877-665544332211";
const EMAIL = "ana@example.com";
const BASE = "https://retrospend.app";
const OLD = "my old password";
/** What prelogin answers before the account is keyed, and what OLD derives to. */
const NOW = {
	salt: toBase64Url(new Uint8Array(16).fill(7)),
	...ARGON2_DEFAULT,
};
let oldSecret: string;
const NEW = "A brand new passphrase 7";

const refusal = (status: number, code?: string) =>
	Object.assign(new Error("x"), { status, code });

type Sent = {
	wraps: { role: string; targetId: string; wrapped: string }[];
	kdf: unknown;
	publicKey: string;
	authKey: string;
	currentPassword: string;
	totpCode?: string;
};

function rig(
	script: {
		enable?: (n: number) => void;
		/** The send commits and then its answer is lost (no answer at all). */
		lose?: (n: number) => boolean;
		/** The send never answers (and has stored nothing yet). */
		hang?: (n: number) => boolean;
		/** The send commits and a gateway answers 502. */
		gateway?: (n: number) => boolean;
		/** The keystore cannot be read. */
		unreadable?: boolean;
		/** What this phone knows of the account's protection. */
		protection?: "protected" | "unknown";
		spoil?: (answer: Record<string, unknown>) => void;
		open?: () => unknown;
		session?: SignInAgain;
		adopt?: PhoneEnableInput["adopt"];
		proved?: PhoneEnableInput["proved"];
		/** What GET /me/protection answers. */
		state?: () => unknown;
		unsent?: number;
		replaces?: true;
	} = {},
	items = new Map<string, string>(),
) {
	const remembered: { publicKey: string; createdAt: string }[] = [];
	let stored: Sent | null = null;
	let enables = 0;
	const enable = jest.fn(async (body: Sent, _opts: unknown) => {
		const n = enables++;
		if (script.hang?.(n)) return new Promise<never>(() => {});
		if (script.lose?.(n)) {
			stored = body;
			throw new TypeError("connection lost");
		}
		if (script.gateway?.(n)) {
			stored = body;
			throw refusal(502);
		}
		script.enable?.(n);
		stored = body;
		return { version: 1, createdAt: "2026-11-19T10:00:00Z", signedOut: 0 };
	});
	const openKeys = jest.fn(async (_body: { authKey: string }) => {
		if (script.open) return script.open();
		if (!stored) throw refusal(404, "not_found");
		const s: Sent = stored;
		const wrap = (role: string) => ({
			id: "id",
			...s.wraps.find((w) => w.role === role),
		});
		const recovery = fromBase64Url(
			s.wraps.find((w) => w.role === "ak-recovery")?.wrapped ?? "",
		) as Uint8Array;
		const answer: Record<string, unknown> = {
			version: 1,
			createdAt: "2026-11-19T10:00:00Z",
			kdf: s.kdf,
			publicKey: s.publicKey,
			wraps: [wrap("ak-password"), wrap("private-key"), wrap("collection-key")],
			recoveryWrapDigest: toBase64Url(recoveryWrapDigest(real, recovery)),
		};
		script.spoil?.(answer);
		return answer;
	});
	const session: SignInAgain = script.session ?? {
		signIn: jest.fn(async (): Promise<SignInStep> => ({ status: "signedIn" })),
		verifyCode: jest.fn(
			async (): Promise<SignInStep> => ({ status: "signedIn" }),
		),
	};
	const state = jest.fn(async (_input: unknown, _opts: unknown) =>
		script.state
			? script.state()
			: { state: "OFF", receipts: [], blockedBy: [] },
	);
	const input: PhoneEnableInput = {
		api: { enable, openKeys, state } as unknown as PhoneEnableInput["api"],
		baseUrl: BASE,
		email: EMAIL,
		userId: USER,
		me: async () => ({ id: USER, email: EMAIL }),
		prelogin: async () => ({ signIn: "argon2id", kdf: NOW }),
		session: () => session,
		newKey: (() => {
			let n = 0;
			return () => `idem-${++n}`;
		})(),
		replaces: () => script.replaces === true,
		remember: async (record) => void remembered.push(record),
		adopt: script.adopt,
		proved: script.proved,
		unsent: async () => script.unsent ?? 0,
	};
	const made = h.phoneEnableCallbacks(
		input,
		{
			primitives: async () => real,
			paint: async () => {},
			protection: async () => script.protection ?? "unprotected",
			store: {
				getItemAsync: async (k) => {
					if (script.unreadable) throw new Error("keystore");
					return items.get(k) ?? null;
				},
				setItemAsync: async (k, v) => void items.set(k, v),
				deleteItemAsync: async (k) => void items.delete(k),
			},
		},
		ARGON2_DEFAULT,
	);
	return { made, enable, openKeys, state, items, session, remembered };
}

const code = async (run: Promise<unknown>) =>
	failureCode(
		await run.then(
			() => null,
			(e: unknown) => e,
		),
	);

describe("phone enable", () => {
	it("P01: sends the current sign-in secret and the keys once, then reads them back with the new sign-in secret", async () => {
		const r = rig();
		const draft = await r.made.makeKeys();
		const { keyText } = draft;
		expect(r.enable).not.toHaveBeenCalled();
		await r.made.save(draft, { next: NEW, current: OLD, code: null });

		expect(r.enable).toHaveBeenCalledTimes(1);
		const [body, opts] = r.enable.mock.calls[0] as [Sent, unknown];
		expect(opts).toEqual({
			context: { idempotencyKey: "idem-1" },
			signal: expect.anything(),
		});
		expect(body.currentPassword).toBe(oldSecret);
		expect("totpCode" in body).toBe(false);
		expect(body.wraps).toHaveLength(4);
		expect(JSON.stringify(body)).not.toContain(NEW);
		expect(JSON.stringify(body)).not.toContain(keyText);

		expect(r.openKeys).toHaveBeenCalledWith(
			{ authKey: body.authKey },
			expect.anything(),
		);
		// Recorded as keyed in the keystore, under a hash of the address.
		expect([...r.items.values()]).toEqual([
			expect.stringMatching(/^[\w-]{22}$/),
		]);
		expect([...r.items.keys()][0]).not.toContain("ana");
	});

	it("remembers the set it made, and replaces one it did not make only when told so", async () => {
		const own = rig();
		await own.made.save(await own.made.makeKeys(), {
			next: NEW,
			current: OLD,
			code: null,
		});
		const sent = own.enable.mock.calls[0]?.[0] as Sent;
		expect(sent).not.toHaveProperty("replace");
		expect(own.remembered).toEqual([
			{ publicKey: sent.publicKey, createdAt: "2026-11-19T10:00:00Z" },
		]);
		const other = rig({ replaces: true });
		await other.made.save(await other.made.makeKeys(), {
			next: NEW,
			current: OLD,
			code: null,
		});
		expect(other.enable.mock.calls[0]?.[0]).toHaveProperty("replace", true);
	});

	it("asks nobody anything for a new password under 14 characters", async () => {
		const r = rig();
		const draft = await r.made.makeKeys();
		const typed = { next: "Abcdefghij123", current: OLD, code: null };
		expect(await code(r.made.save(draft, typed))).toBe("failed");
		expect(r.state).not.toHaveBeenCalled();
		expect(r.session.signIn).not.toHaveBeenCalled();
		await r.made.save(draft, { ...typed, next: "Abcdefghij1234" });
	});

	it.each([
		["a change this phone has not sent", { unsent: 1 }, "unsent_changes"],
		[
			"what the server names",
			{ state: () => ({ blockedBy: ["receipts_full", "import_waiting"] }) },
			"too_many_switches",
		],
	])("stops at %s, before it signs in or sends", async (_n, script, detail) => {
		const r = rig(script);
		const draft = await r.made.makeKeys();
		await expect(
			r.made.save(draft, { next: NEW, current: OLD, code: null }),
		).rejects.toMatchObject({ code: "blocked", detail });
		expect(r.session.signIn).not.toHaveBeenCalled();
		expect(r.enable).not.toHaveBeenCalled();
	});

	it("goes on with a server that cannot say what is in the way, and not with one that does not answer", async () => {
		const typed = { next: NEW, current: OLD, code: null };
		const older = rig({ state: () => ({ state: "OFF", receipts: [] }) });
		await older.made.save(await older.made.makeKeys(), typed);
		expect(older.enable).toHaveBeenCalledTimes(1);
		const away = rig({
			state: () => {
				throw new TypeError("offline");
			},
		});
		expect(await code(away.made.save(await away.made.makeKeys(), typed))).toBe(
			"unreachable",
		);
		expect(away.session.signIn).not.toHaveBeenCalled();
	});

	it("proves the password through the session, then gives the holder the new secret", async () => {
		const proved = jest.fn();
		const r = rig({ proved });
		const draft = await r.made.makeKeys();
		await r.made.save(draft, { next: NEW, current: OLD, code: null });
		expect(r.session.signIn).toHaveBeenCalledWith(EMAIL, oldSecret);
		const sent = r.enable.mock.calls[0]?.[0] as Sent;
		expect(proved.mock.calls).toEqual([[sent.authKey]]);
	});

	it("gives the phone's key holder the keys once they read back", async () => {
		const adopt = jest.fn(async (_keys: unknown) => undefined);
		const r = rig({ adopt });
		const draft = await r.made.makeKeys();
		expect(adopt).not.toHaveBeenCalled();
		await r.made.save(draft, { next: NEW, current: OLD, code: null });
		expect(adopt).toHaveBeenCalledTimes(1);
		expect(adopt.mock.calls[0]?.[0]).toMatchObject({
			createdAt: "2026-11-19T10:00:00Z",
		});
	});

	it("sends the code when there is one, and after a server failure reads back first and sends under a new Idempotency-Key", async () => {
		const r = rig({
			enable: (n) => {
				if (n === 0) throw refusal(500, "server_error");
			},
		});
		const draft = await r.made.makeKeys();
		expect(
			await code(
				r.made.save(draft, { next: NEW, current: OLD, code: "123456" }),
			),
		).toBe("failed");
		await r.made.save(draft, { next: NEW, current: OLD, code: "654321" });
		const calls = r.enable.mock.calls as [
			Sent,
			{ context: { idempotencyKey: string } },
		][];
		expect(calls.map((c) => c[1].context.idempotencyKey)).toEqual([
			"idem-1",
			"idem-2",
		]);
		expect(calls.map((c) => c[0].totpCode)).toEqual(["123456", "654321"]);
		expect(r.openKeys).toHaveBeenCalledTimes(2);
	});

	it("P01: is a final error when the server answers another ak-recovery digest", async () => {
		const r = rig({
			spoil: (a) => {
				const d = fromBase64Url(a.recoveryWrapDigest as string) as Uint8Array;
				d[0] = (d[0] ?? 0) ^ 1;
				a.recoveryWrapDigest = toBase64Url(d);
			},
		});
		const draft = await r.made.makeKeys();
		const c = await code(
			r.made.save(draft, { next: NEW, current: OLD, code: null }),
		);
		expect(c).toBe("checkFailed");
		expect(isFinalFailure(c as "checkFailed")).toBe(true);
		// The keys are on the server: this phone remembers it.
		expect([...r.items.values()]).toEqual([
			expect.stringMatching(/^[\w-]{22}$/),
		]);
	});

	it("is final when the read-back is refused for the new sign-in secret", async () => {
		const r = rig({
			open: () => {
				throw refusal(400, "wrong_password");
			},
		});
		const draft = await r.made.makeKeys();
		expect(
			await code(r.made.save(draft, { next: NEW, current: OLD, code: null })),
		).toBe("checkFailed");
	});

	it("P01: is not final when the read-back gets no answer: saving again reads back and sends nothing", async () => {
		let answered = false;
		const r = rig({
			open: () => {
				if (!answered) throw refusal(429);
				return {};
			},
		});
		const draft = await r.made.makeKeys();
		expect(
			await code(r.made.save(draft, { next: NEW, current: OLD, code: null })),
		).toBe("tooMany");
		answered = true;
		expect(
			await code(r.made.save(draft, { next: NEW, current: OLD, code: null })),
		).toBe("checkFailed");
		expect(r.enable).toHaveBeenCalledTimes(1);
	});

	it("A: a send whose answer is lost is read back when saved again, and is not sent twice", async () => {
		const r = rig({ lose: (n) => n === 0 });
		const draft = await r.made.makeKeys();
		expect(
			await code(
				r.made.save(draft, { next: NEW, current: OLD, code: "111111" }),
			),
		).toBe("unreachable");
		await r.made.save(draft, { next: NEW, current: OLD, code: "222222" });
		expect(r.enable).toHaveBeenCalledTimes(1);
		expect([...r.items.values()]).toEqual([
			expect.stringMatching(/^[\w-]{22}$/),
		]);
	});

	it("C: a gateway 502 after the commit is read back when saved again, never sent under the used key", async () => {
		const r = rig({ gateway: (n) => n === 0 });
		const draft = await r.made.makeKeys();
		expect(
			await code(
				r.made.save(draft, { next: NEW, current: OLD, code: "111111" }),
			),
		).toBe("failed");
		await r.made.save(draft, { next: NEW, current: OLD, code: "222222" });
		expect(r.enable).toHaveBeenCalledTimes(1);
		expect([...r.items.values()]).toEqual([
			expect.stringMatching(/^[\w-]{22}$/),
		]);
	});

	it("sends nothing from a phone that holds the keyed record, or whose keystore cannot be read", async () => {
		const items = new Map<string, string>();
		const first = rig({}, items);
		await first.made.save(await first.made.makeKeys(), {
			next: NEW,
			current: OLD,
			code: null,
		});
		expect(items.size).toBe(1);

		// A server that now says "no keys" meets the same phone.
		const lying = rig({}, items);
		const draft = await lying.made.makeKeys();
		expect(
			await code(
				lying.made.save(draft, { next: NEW, current: OLD, code: null }),
			),
		).toBe("answerRefused");
		expect(lying.enable).not.toHaveBeenCalled();

		const broken = rig({ unreadable: true });
		const d2 = await broken.made.makeKeys();
		expect(
			await code(broken.made.save(d2, { next: NEW, current: OLD, code: null })),
		).toBe("failed");
		expect(broken.enable).not.toHaveBeenCalled();
	});

	it.each(["protected", "unknown"] as const)(
		"makes no second key set for an account that is %s here, whatever the server says of its keys",
		async (protection) => {
			const r = rig({ protection });
			const draft = await r.made.makeKeys();
			expect(
				await code(r.made.save(draft, { next: NEW, current: OLD, code: null })),
			).toBe("answerRefused");
			expect(r.enable).not.toHaveBeenCalled();
			expect(r.openKeys).not.toHaveBeenCalled();
			expect(r.items.size).toBe(0);
		},
	);

	it.each([
		[400, "wrong_password", "wrongPassword"],
		[400, "wrong_two_factor_code", "wrongCode"],
		[400, "two_factor_required", "wrongCode"],
		[429, "rate_limited", "tooMany"],
		[501, "not_implemented", "notOffered"],
		[409, "conflict", "failed"],
		[403, "email_not_verified", "failed"],
		[500, "server_error", "failed"],
	])(
		"words a %s %s from the enable route as %s",
		async (status, c, expected) => {
			const r = rig({
				enable: () => {
					throw refusal(status, c);
				},
			});
			const draft = await r.made.makeKeys();
			expect(
				await code(r.made.save(draft, { next: NEW, current: OLD, code: null })),
			).toBe(expected);
			expect(r.openKeys).not.toHaveBeenCalled();
			expect(r.items.size).toBe(0);
		},
	);

	it("says it could not be reached when there is no answer at all", async () => {
		const r = rig({
			enable: () => {
				throw new TypeError("offline");
			},
		});
		const draft = await r.made.makeKeys();
		expect(
			await code(r.made.save(draft, { next: NEW, current: OLD, code: null })),
		).toBe("unreachable");
	});
});

describe("an old session", () => {
	const stale = (n: number) => {
		if (n === 0) throw refusal(403, "session_not_fresh");
	};
	const session = (
		signIn: SignInStep,
		verify: SignInStep = { status: "signedIn" },
	): SignInAgain & { calls: string[] } => {
		const calls: string[] = [];
		return {
			calls,
			signIn: jest.fn(async (e: string, p: string) => {
				calls.push(`signIn ${e} ${p}`);
				return signIn;
			}),
			verifyCode: jest.fn(async (c: string) => {
				calls.push(`verify ${c}`);
				return verify;
			}),
		};
	};

	it("signs in again through the session with the secret it has, and sends the same request again", async () => {
		const s = session({ status: "signedIn" });
		const r = rig({ enable: stale, session: s });
		const draft = await r.made.makeKeys();
		await r.made.save(draft, { next: NEW, current: OLD, code: null });
		const proof = `signIn ${EMAIL} ${oldSecret}`;
		expect(s.calls).toEqual([proof, proof]);
		const calls = r.enable.mock.calls as [
			Sent,
			{ context: { idempotencyKey: string } },
		][];
		expect(calls).toHaveLength(2);
		expect(calls[1]?.[1].context.idempotencyKey).toBe(
			calls[0]?.[1].context.idempotencyKey,
		);
		expect(calls[1]?.[0]).toEqual(calls[0]?.[0]);
		expect(r.openKeys).toHaveBeenCalledTimes(1);
	});

	it("asks for the code next when the account has two-factor", async () => {
		const s = session({ status: "twoFactor" });
		const r = rig({ enable: stale, session: s });
		const draft = await r.made.makeKeys();
		await r.made.save(draft, { next: NEW, current: OLD, code: "123456" });
		const proof = [`signIn ${EMAIL} ${oldSecret}`, "verify 123456"];
		expect(s.calls).toEqual([...proof, ...proof]);
	});

	it.each([
		[
			"a wrong password",
			{ status: "error", reason: "invalidCredentials" },
			undefined,
			"wrongPassword",
		],
		[
			"a rate limit",
			{ status: "error", reason: "rateLimited" },
			undefined,
			"tooMany",
		],
		[
			"no network",
			{ status: "error", reason: "network" },
			undefined,
			"unreachable",
		],
		[
			"an hour's limit",
			{ status: "error", reason: "tries" },
			undefined,
			"triesSpent",
		],
		[
			"a wrong code",
			{ status: "twoFactor" },
			{ status: "error", reason: "invalidCode" },
			"wrongCode",
		],
	] as const)(
		"words %s while signing in as %s and sends nothing",
		async (_n, first, then, expected) => {
			const s = session(first as SignInStep, then as SignInStep | undefined);
			const r = rig({ session: s });
			const draft = await r.made.makeKeys();
			expect(
				await code(
					r.made.save(draft, { next: NEW, current: OLD, code: "123456" }),
				),
			).toBe(expected);
			expect(r.enable).not.toHaveBeenCalled();
			expect(r.openKeys).not.toHaveBeenCalled();
		},
	);
});

describe("signInStepOf", () => {
	it("reads the session's answer: invalid credentials and an invalid code are the server refusing what was typed", () => {
		const err = (reason: string) =>
			h.signInStepOf({ status: "error", reason } as SignInStep);
		expect(err("invalidCredentials")).toEqual({
			status: "error",
			kind: "rejected",
		});
		expect(err("invalidCode")).toEqual({ status: "error", kind: "rejected" });
		expect(err("rateLimited")).toEqual({
			status: "error",
			kind: "rateLimited",
		});
		for (const reason of ["tries", "triesNewDevice"])
			expect(err(reason)).toEqual({ status: "error", kind: "triesSpent" });
		expect(err("network")).toEqual({ status: "error", kind: "unreachable" });
		expect(err("emailNotVerified")).toEqual({ status: "error", kind: "other" });
		expect(err("unknown")).toEqual({ status: "error", kind: "other" });
		expect(h.signInStepOf({ status: "twoFactor" })).toEqual({
			status: "twoFactor",
		});
		expect(h.signInStepOf({ status: "signedIn" })).toEqual({
			status: "signedIn",
		});
	});
});

describe("phone enable, a request that never answers", () => {
	afterEach(() => jest.useRealTimers());

	it("gives up on a send after 30 seconds, reads the server back, and sends again under a new Idempotency-Key when nothing was stored", async () => {
		const r = rig({ hang: (n) => n === 0 });
		const draft = await r.made.makeKeys();
		jest.useFakeTimers();
		const first = code(
			r.made.save(draft, { next: NEW, current: OLD, code: null }),
		);
		await jest.advanceTimersByTimeAsync(29_000);
		expect(r.enable).toHaveBeenCalledTimes(1);
		await jest.advanceTimersByTimeAsync(1_000);
		// Not final: the person can try again.
		expect(isFinalFailure(await first)).toBe(false);
		jest.useRealTimers();
		await r.made.save(draft, { next: NEW, current: OLD, code: null });
		expect(r.enable).toHaveBeenCalledTimes(2);
		const keys = (
			r.enable.mock.calls as [
				unknown,
				{ context: { idempotencyKey: string } },
			][]
		).map((c) => c[1].context.idempotencyKey);
		expect(keys[1]).not.toBe(keys[0]);
	});

	it("gives up on the read-back too, as a failure that is not final", async () => {
		const r = rig({ open: () => new Promise<never>(() => {}) });
		const draft = await r.made.makeKeys();
		jest.useFakeTimers();
		const run = code(
			r.made.save(draft, { next: NEW, current: OLD, code: null }),
		);
		await jest.advanceTimersByTimeAsync(30_000);
		expect(isFinalFailure(await run)).toBe(false);
		expect(r.openKeys).toHaveBeenCalledTimes(1);
	});

	it("gives up on the sign-in after 30 seconds, and sends nothing", async () => {
		const r = rig({
			session: {
				signIn: jest.fn(() => new Promise<never>(() => {})),
				verifyCode: jest.fn(),
			},
		});
		const draft = await r.made.makeKeys();
		jest.useFakeTimers();
		const run = code(
			r.made.save(draft, { next: NEW, current: OLD, code: null }),
		);
		await jest.advanceTimersByTimeAsync(30_000);
		expect(isFinalFailure(await run)).toBe(false);
		expect(r.enable).not.toHaveBeenCalled();
	});
});
