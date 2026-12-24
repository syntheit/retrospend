import {
	ARGON2_DEFAULT,
	fromBase64Url,
	type Primitives,
	recoveryWrapDigest,
	toBase64Url,
} from "@retrospend/crypto";
import {
	deriveSignInSecret,
	type EnableSignInStep,
	failureCode,
	isFinalFailure,
} from "@retrospend/crypto/client";
import { createWebPrimitives } from "@retrospend/crypto/web";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { type SessionRefresh, webEnableCallbacks } from "./enable";
import type { OldAccountSender } from "./old-account";
import { signInStepOf } from "./password";

// Every derivation is a full Argon2id run (64 MiB, 3 passes), slow on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

// The web's side of turning on protection: the routes and bodies it sends, the
// Idempotency-Key, the read-back it asks for, signing in again for an old
// session, and the record. The flow itself (checks before sending, the
// digest, the words each failure gets, the wiping) is
// packages/crypto/test/client-enable-flow.test.ts; this file runs it through
// the web ports with a scripted server and cheaper parameters than the real ones.
const ACCOUNT = {
	id: "0b1f2e3d-4c5b-4a69-8877-665544332211",
	email: "Person@Example.com",
};
const ENABLE = "/api/v1/me/protection/enable";
const OPEN = "/api/v1/me/protection/keys/open";
const OLD = "my old password";

/** What prelogin answers before the account is keyed, and what OLD derives to with it. */
const NOW = {
	salt: toBase64Url(new Uint8Array(16).fill(7)),
	...ARGON2_DEFAULT,
};
let p: Primitives;
let oldSecret: string;
beforeAll(async () => {
	p = await createWebPrimitives();
	oldSecret = await deriveSignInSecret({ primitives: async () => p }, OLD, NOW);
});

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
const problem = (code: string, status: number) =>
	json({ code, status }, status);

type Sent = Record<string, unknown> & {
	wraps: { role: string; targetId: string; wrapped: string }[];
	kdf: { salt: string };
	publicKey: string;
	authKey: string;
};

type Script = {
	enable?: (n: number) => Response | null;
	/** The send commits and then its answer is lost (the connection drops). */
	lose?: (n: number) => boolean;
	/** The send commits and a gateway answers 502 with no body. */
	gateway?: (n: number) => boolean;
	spoil?: (answer: Record<string, unknown>) => void;
	open?: () => Response;
	/** The answers of prelogin in turn, then the last one; a moved account by default. */
	prelogin?: unknown[];
	/** What GET /me answers; the account as the tab knows it by default. */
	me?: unknown;
	old?: OldAccountSender;
};

function setup(
	script: Script = {},
	session?: SessionRefresh,
	store = new Map<string, string>(),
) {
	const calls: { url: string; init: RequestInit | undefined; body: Sent }[] =
		[];
	let stored: Sent | null = null;
	let enables = 0;
	let asked = 0;
	const fetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
		const path = String(url);
		if (path === "/api/v1/me") return json(script.me ?? ACCOUNT);
		const body = JSON.parse(String(init?.body)) as Sent;
		calls.push({ url: path, init, body });
		if (path === "/api/v1/auth/prelogin") {
			const answers = script.prelogin ?? [{ signIn: "argon2id", kdf: NOW }];
			return json(answers[Math.min(asked++, answers.length - 1)]);
		}
		if (path === ENABLE) {
			if (script.lose?.(enables)) {
				enables++;
				stored = body;
				throw new TypeError("connection lost");
			}
			if (script.gateway?.(enables)) {
				enables++;
				stored = body;
				return new Response("bad gateway", { status: 502 });
			}
			const refused = script.enable?.(enables++);
			if (refused) return refused;
			stored = body;
			return json({
				version: 1,
				createdAt: "2026-11-19T10:00:00Z",
				signedOut: 0,
			});
		}
		if (path === OPEN) {
			if (script.open) return script.open();
			if (!stored) return problem("not_found", 404);
			const s = stored;
			const wrap = (role: string) => ({
				id: crypto.randomUUID(),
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
				wraps: [
					wrap("ak-password"),
					wrap("private-key"),
					wrap("collection-key"),
				],
				recoveryWrapDigest: toBase64Url(recoveryWrapDigest(p, recovery)),
			};
			script.spoil?.(answer);
			return json(answer);
		}
		return problem("not_found", 404);
	});
	const made = webEnableCallbacks(ACCOUNT, {
		params: ARGON2_DEFAULT,
		deps: {
			fetch: fetch as typeof globalThis.fetch,
			storage: {
				getItem: (k) => store.get(k) ?? null,
				setItem: (k, v) => void store.set(k, v),
				removeItem: (k) => void store.delete(k),
			},
			paint: async () => {},
			primitives: async () => p,
			newKey: (() => {
				let n = 0;
				return () => `idem-${++n}`;
			})(),
			...(session ? { session } : {}),
			...(script.old ? { old: script.old } : {}),
		},
	});
	const to = (path: string) => calls.filter((c) => c.url === path);
	return { made, calls, to, store };
}

const headerOf = (
	c: { init: RequestInit | undefined } | undefined,
	name: string,
) => (c?.init?.headers as Record<string, string> | undefined)?.[name];

const code = async (run: Promise<unknown>) =>
	failureCode(
		await run.then(
			() => null,
			(e: unknown) => e,
		),
	);

describe("web enable", () => {
	it("P01: sends the current sign-in secret and the keys once, then reads them back with the new sign-in secret", async () => {
		const t = setup();
		const draft = await t.made.makeKeys("A brand new passphrase 7");
		expect(t.calls).toHaveLength(0);
		await t.made.save(draft, { password: OLD, code: null });

		const enable = t.to(ENABLE);
		expect(enable).toHaveLength(1);
		expect(enable[0]?.init?.method).toBe("POST");
		expect(headerOf(enable[0], "idempotency-key")).toBe("idem-1");
		expect(enable[0]?.init?.credentials).toBe("same-origin");
		expect(enable[0]?.body.currentPassword).toBe(oldSecret);
		expect(JSON.stringify(t.calls)).not.toContain(OLD);
		expect("totpCode" in (enable[0]?.body ?? {})).toBe(false);
		expect(enable[0]?.body.wraps).toHaveLength(4);
		expect(JSON.stringify(enable[0]?.body)).not.toContain(
			"A brand new passphrase 7",
		);

		// Read back with the sign-in secret the server now holds, and no key.
		const open = t.to(OPEN);
		expect(open).toHaveLength(1);
		expect(open[0]?.body).toEqual({ authKey: enable[0]?.body.authKey });
		expect(headerOf(open[0], "idempotency-key")).toBeUndefined();
		// The address is recorded as keyed, under a hash of it.
		expect([...t.store.values()]).toEqual([t.to(ENABLE)[0]?.body.kdf.salt]);
		expect([...t.store.keys()][0]).not.toContain("example");
	});

	it("sends the two-factor code when there is one, and after a server failure reads back first and sends under a new Idempotency-Key", async () => {
		const t = setup({
			enable: (n) => (n === 0 ? problem("server_error", 500) : null),
		});
		const draft = await t.made.makeKeys("A brand new passphrase 7");
		expect(
			await code(t.made.save(draft, { password: OLD, code: "123456" })),
		).toBe("failed");
		await t.made.save(draft, { password: OLD, code: "654321" });
		const enable = t.to(ENABLE);
		expect(enable.map((c) => headerOf(c, "idempotency-key"))).toEqual([
			"idem-1",
			"idem-2",
		]);
		expect(enable.map((c) => c.body.totpCode)).toEqual(["123456", "654321"]);
		// The retry looked first (no keys), then the finished save read back.
		expect(t.to(OPEN)).toHaveLength(2);
	});

	it("P01: is a final error when the server answers another ak-recovery digest", async () => {
		const t = setup({
			spoil: (answer) => {
				const d = fromBase64Url(
					answer.recoveryWrapDigest as string,
				) as Uint8Array;
				d[0] = (d[0] ?? 0) ^ 1;
				answer.recoveryWrapDigest = toBase64Url(d);
			},
		});
		const draft = await t.made.makeKeys("A brand new passphrase 7");
		const c = await code(t.made.save(draft, { password: OLD, code: null }));
		expect(c).toBe("checkFailed");
		expect(isFinalFailure(c as "checkFailed")).toBe(true);
		// The account is keyed on the server: this browser remembers it.
		expect([...t.store.values()]).toEqual([t.to(ENABLE)[0]?.body.kdf.salt]);
	});

	it("is final when the server refuses the new sign-in secret at the read-back", async () => {
		const t = setup({ open: () => problem("wrong_password", 400) });
		const draft = await t.made.makeKeys("A brand new passphrase 7");
		expect(await code(t.made.save(draft, { password: OLD, code: null }))).toBe(
			"checkFailed",
		);
	});

	it("P01: is not final when the read-back gets no answer: saving again reads back and sends nothing", async () => {
		let answer = false;
		const t = setup({
			open: () => {
				if (!answer) return problem("rate_limited", 429);
				return json({});
			},
		});
		const draft = await t.made.makeKeys("A brand new passphrase 7");
		expect(await code(t.made.save(draft, { password: OLD, code: null }))).toBe(
			"tooMany",
		);
		answer = true;
		// Another answer than a key set is a real mismatch.
		expect(await code(t.made.save(draft, { password: OLD, code: null }))).toBe(
			"checkFailed",
		);
		expect(t.to(ENABLE)).toHaveLength(1);
	});

	it("A: a send whose answer is lost is read back when saved again, and is not sent twice", async () => {
		const t = setup({ lose: (n) => n === 0 });
		const draft = await t.made.makeKeys("A brand new passphrase 7");
		expect(
			await code(t.made.save(draft, { password: OLD, code: "111111" })),
		).toBe("failed");
		await t.made.save(draft, { password: OLD, code: "222222" });
		expect(t.to(ENABLE)).toHaveLength(1);
		expect(t.to(ENABLE)[0]?.body.totpCode).toBe("111111");
		expect([...t.store.values()]).toEqual([t.to(ENABLE)[0]?.body.kdf.salt]);
	});

	it("C: a gateway 502 after the commit is read back when saved again, never sent under the used key", async () => {
		const t = setup({ gateway: (n) => n === 0 });
		const draft = await t.made.makeKeys("A brand new passphrase 7");
		expect(
			await code(t.made.save(draft, { password: OLD, code: "111111" })),
		).toBe("failed");
		await t.made.save(draft, { password: OLD, code: "222222" });
		expect(t.to(ENABLE)).toHaveLength(1);
		expect([...t.store.values()]).toEqual([t.to(ENABLE)[0]?.body.kdf.salt]);
	});

	it("sends nothing from a browser that remembers the account as keyed, even when the server says it has no keys", async () => {
		const store = new Map<string, string>();
		const first = setup({}, undefined, store);
		const done = await first.made.makeKeys("A brand new passphrase 7");
		await first.made.save(done, { password: OLD, code: null });
		expect(store.size).toBe(1);

		// A server that now answers "no keys" (a lying one) meets the same browser.
		const lying = setup({}, undefined, store);
		const draft = await lying.made.makeKeys("Another passphrase 8");
		expect(
			await code(lying.made.save(draft, { password: OLD, code: null })),
		).toBe("answerRefused");
		expect(lying.to(ENABLE)).toHaveLength(0);
		expect(JSON.stringify(lying.calls)).not.toContain(OLD);
	});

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
			const t = setup({ enable: () => problem(c, status) });
			const draft = await t.made.makeKeys("A brand new passphrase 7");
			expect(
				await code(t.made.save(draft, { password: OLD, code: null })),
			).toBe(expected);
			expect(t.to(OPEN)).toHaveLength(0);
			expect(t.store.size).toBe(0);
		},
	);

	it("says it could not be reached when the network fails", async () => {
		const broken = webEnableCallbacks(ACCOUNT, {
			params: ARGON2_DEFAULT,
			deps: {
				fetch: (() => Promise.reject(new TypeError("offline"))) as typeof fetch,
				storage: null,
				paint: async () => {},
				primitives: async () => p,
			},
		});
		const other = await broken.makeKeys("A brand new passphrase 7");
		expect(await code(broken.save(other, { password: OLD, code: null }))).toBe(
			"failed",
		);
	});
});

describe("an account that has not moved", () => {
	const answers = [
		{ signIn: "old", kdf: null },
		{ signIn: "argon2id", kdf: NOW },
	];
	const mover = (move: OldAccountSender["move"]) => ({
		signIn: vi.fn(),
		move: vi.fn(move),
	});

	it("is moved first in the same sheet, then sent with its secret", async () => {
		const old = mover(async () => undefined);
		const t = setup({ prelogin: answers, old });
		const draft = await t.made.makeKeys("A brand new passphrase 7");
		await t.made.save(draft, { password: OLD, code: null });
		expect(old.move).toHaveBeenCalledTimes(1);
		expect(old.move.mock.calls[0]?.[0]).toBe(OLD);
		expect(t.to(ENABLE).map((c) => c.body.currentPassword)).toEqual([
			oldSecret,
		]);
		// The typed text went to the move and nowhere else.
		expect(JSON.stringify(t.calls)).not.toContain(OLD);
	});

	it.each([
		["BAD_REQUEST", "wrongPassword"],
		["TOO_MANY_REQUESTS", "tooMany"],
		["INTERNAL_SERVER_ERROR", "failed"],
	])(
		"words a move refused with %s as %s, and sends no keys",
		async (refused, expected) => {
			const old = mover(async () => {
				throw Object.assign(new Error("no"), { data: { code: refused } });
			});
			const t = setup({ prelogin: answers, old });
			const draft = await t.made.makeKeys("A brand new passphrase 7");
			expect(
				await code(t.made.save(draft, { password: OLD, code: null })),
			).toBe(expected);
			expect(t.to(ENABLE)).toHaveLength(0);
		},
	);
});

describe("an email changed in another tab", () => {
	it("asks prelogin and signs in again with the address of now", async () => {
		const signIn = vi.fn(
			async (_email: string, _secret: string): Promise<EnableSignInStep> => ({
				status: "signedIn",
			}),
		);
		const t = setup(
			{
				me: { ...ACCOUNT, email: "new@example.com" },
				enable: (n) => (n === 0 ? problem("session_not_fresh", 403) : null),
			},
			{ signIn, verifyCode: vi.fn() },
		);
		const draft = await t.made.makeKeys("A brand new passphrase 7");
		await t.made.save(draft, { password: OLD, code: null });
		expect(t.to("/api/v1/auth/prelogin").map((c) => c.body)).toEqual([
			{ email: "new@example.com" },
		]);
		expect(signIn.mock.calls).toEqual([["new@example.com", oldSecret]]);
	});
});

describe("the new password", () => {
	it("is refused under 14 characters, before any key is made", async () => {
		const t = setup();
		await expect(t.made.makeKeys("Abcdefghij123")).rejects.toMatchObject({
			name: "EnableFailure",
		});
		await expect(t.made.makeKeys("Abcdefghijk123")).resolves.toBeDefined();
	});
});

describe("an old session", () => {
	const session = (steps: {
		signIn: EnableSignInStep;
		verify?: EnableSignInStep;
	}) => {
		const calls: string[] = [];
		const refresh: SessionRefresh = {
			signIn: vi.fn(async (email, password): Promise<EnableSignInStep> => {
				calls.push(`signIn ${email} ${password}`);
				return steps.signIn;
			}),
			verifyCode: vi.fn(async (c): Promise<EnableSignInStep> => {
				calls.push(`verify ${c}`);
				return steps.verify ?? { status: "signedIn" };
			}),
		};
		return { refresh, calls };
	};
	const stale = (n: number) =>
		n === 0 ? problem("session_not_fresh", 403) : null;

	it("signs in again with the secret and sends the same request again", async () => {
		const s = session({ signIn: { status: "signedIn" } });
		const t = setup({ enable: stale }, s.refresh);
		const draft = await t.made.makeKeys("A brand new passphrase 7");
		await t.made.save(draft, { password: OLD, code: null });
		expect(s.calls).toEqual([`signIn person@example.com ${oldSecret}`]);
		const enable = t.to(ENABLE);
		expect(enable).toHaveLength(2);
		expect(headerOf(enable[1], "idempotency-key")).toBe(
			headerOf(enable[0], "idempotency-key"),
		);
		expect(enable[1]?.body).toEqual(enable[0]?.body);
		expect(t.to(OPEN)).toHaveLength(1);
	});

	it("asks for the code next when the account has two-factor", async () => {
		const s = session({ signIn: { status: "twoFactor" } });
		const t = setup({ enable: stale }, s.refresh);
		const draft = await t.made.makeKeys("A brand new passphrase 7");
		await t.made.save(draft, { password: OLD, code: "123456" });
		expect(s.calls).toEqual([
			`signIn person@example.com ${oldSecret}`,
			"verify 123456",
		]);
	});

	it.each([
		[
			"a wrong password",
			{ signIn: { status: "error", kind: "rejected" } },
			"wrongPassword",
		],
		[
			"a rate limit",
			{ signIn: { status: "error", kind: "rateLimited" } },
			"tooMany",
		],
		[
			"no network",
			{ signIn: { status: "error", kind: "unreachable" } },
			"failed",
		],
		[
			"a wrong code",
			{
				signIn: { status: "twoFactor" },
				verify: { status: "error", kind: "rejected" },
			},
			"wrongCode",
		],
	] as const)(
		"words %s while signing in again as %s and does not send twice",
		async (_n, steps, expected) => {
			const s = session(
				steps as { signIn: EnableSignInStep; verify?: EnableSignInStep },
			);
			const t = setup({ enable: stale }, s.refresh);
			const draft = await t.made.makeKeys("A brand new passphrase 7");
			expect(
				await code(t.made.save(draft, { password: OLD, code: "123456" })),
			).toBe(expected);
			expect(t.to(ENABLE)).toHaveLength(1);
			expect(t.to(OPEN)).toHaveLength(0);
		},
	);
});

describe("signInStepOf", () => {
	it("reads better-auth's answer: 400 and 401 are the server refusing what was typed", () => {
		const err = (status?: number) =>
			signInStepOf({ data: null, error: { status } });
		expect(err(401)).toEqual({ status: "error", kind: "rejected" });
		expect(err(400)).toEqual({ status: "error", kind: "rejected" });
		expect(err(429)).toEqual({ status: "error", kind: "rateLimited" });
		expect(err(undefined)).toEqual({ status: "error", kind: "unreachable" });
		expect(err(500)).toEqual({ status: "error", kind: "other" });
		expect(err(403)).toEqual({ status: "error", kind: "other" });
		expect(
			signInStepOf({ data: { twoFactorRedirect: true }, error: null }),
		).toEqual({ status: "twoFactor" });
		expect(signInStepOf({ data: { user: {} }, error: null })).toEqual({
			status: "signedIn",
		});
	});
});
