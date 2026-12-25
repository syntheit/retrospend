import {
	type Primitives,
	parseCredentialText,
	toBase64Url,
} from "@retrospend/crypto";
import { deriveSignInSecret } from "@retrospend/crypto/client";
import { createWebPrimitives } from "@retrospend/crypto/web";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { MOVE_WAIT_MS } from "./old-account";
import {
	type AuthResult,
	newPasswordText,
	type PasswordDeps,
	sessionSecret,
	signInStepOf,
	signInWithPassword,
} from "./password";
import { accountIsKeyed, SignInSecretError } from "./sign-in-secret";

// What the web's forms do with a typed password, against a server that keeps
// one account the way the real one does (services/auth/credential.ts): an old
// row takes the typed password, a moved one only the secret of its salt. The
// same journeys run on the real server in e2e.

// Every derivation is a full Argon2id run (64 MiB, 3 passes), slow on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

const EMAIL = "person@example.com";
const PASSWORD = "Correct horse 1";
const ACCOUNT = { id: "user-1", email: EMAIL };
const OK: AuthResult = { data: { user: {} }, error: null };
const NO: AuthResult = { data: null, error: { status: 401 } };
const CODE: AuthResult = { data: { twoFactorRedirect: true }, error: null };

let p: Primitives;
beforeAll(async () => {
	p = await createWebPrimitives();
});
afterEach(() => vi.useRealTimers());

const refused = (code: string) =>
	Object.assign(new Error(code), { data: { code } });
const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status });

type Row =
	| { typed: string }
	| { salt: string; secret: string; keyed?: boolean }
	| null;

function world(start: Row = null, twoFactor = false) {
	const store = new Map<string, string>();
	const state = { row: start, me: { ...ACCOUNT } as object };
	/** Every request that could carry a password, as sent. */
	const sent: { to: string; password: string }[] = [];
	const kdfOf = (salt: string) => ({ salt, memoryKiB: 65536, passes: 3 });
	const answer = (accepts: boolean): AuthResult =>
		accepts ? (twoFactor ? CODE : OK) : NO;
	const deps = {
		fetch: (async (url: unknown, init?: RequestInit) => {
			sent.push({ to: String(url), password: String(init?.body) });
			const { row } = state;
			if (url === "/api/v1/me") return json(state.me);
			if (url === "/api/v1/auth/prelogin") {
				if (row && "typed" in row) return json({ signIn: "old", kdf: null });
				const salt = row?.salt ?? toBase64Url(new Uint8Array(16).fill(5));
				return json({ signIn: "argon2id", kdf: kdfOf(salt) });
			}
			return row && "keyed" in row && row.keyed
				? json({ version: 1, kdf: kdfOf(row.salt) })
				: json({}, 404);
		}) as typeof fetch,
		storage: {
			getItem: (k: string) => store.get(k) ?? null,
			setItem: (k: string, v: string) => void store.set(k, v),
			removeItem: (k: string) => void store.delete(k),
		},
		paint: async () => {},
		primitives: async () => p,
		signIn: vi.fn(async (_email: string, secret: string) => {
			sent.push({ to: "sign-in", password: secret });
			const { row } = state;
			return answer(row !== null && "secret" in row && row.secret === secret);
		}),
		old: {
			signIn: vi.fn(async (_email: string, typed: string) => {
				sent.push({ to: "old sign-in", password: typed });
				const { row } = state;
				return answer(row !== null && "typed" in row && row.typed === typed);
			}),
			move: vi.fn(async (typed: string, credential: string) => {
				sent.push({ to: "move", password: typed });
				const { row } = state;
				if (!row || !("typed" in row)) throw refused("CONFLICT");
				if (row.typed !== typed) throw refused("BAD_REQUEST");
				store_(credential);
			}),
		},
	} satisfies PasswordDeps;
	/** What sign-up, reset and change store. */
	const store_ = (credential: string) => {
		const made = parseCredentialText(credential);
		if (!made) throw refused("BAD_REQUEST");
		state.row = { salt: made.kdf.salt, secret: made.secret };
	};
	return { deps, state, sent, store, setPassword: store_ };
}

const codeOf = (run: Promise<unknown>) =>
	run.then(
		() => "none",
		(e: unknown) => (e instanceof SignInSecretError ? e.code : String(e)),
	);
const signIn = async (w: ReturnType<typeof world>, password = PASSWORD) =>
	(await signInWithPassword(` ${EMAIL.toUpperCase()}`, password, w.deps))
		.result;

describe("signing in to an account that has not moved", () => {
	it("sends what was typed, moves the account, and the next sign-in sends the secret", async () => {
		const w = world({ typed: PASSWORD });
		expect(await signIn(w)).toBe(OK);
		expect(w.deps.old.signIn).toHaveBeenCalledWith(EMAIL, PASSWORD);
		expect(w.deps.old.move).toHaveBeenCalledTimes(1);
		w.sent.length = 0;
		expect(await signIn(w)).toBe(OK);
		expect(JSON.stringify(w.sent)).not.toContain(PASSWORD);
	});

	it("waits for the two-factor code before it moves anything", async () => {
		const w = world({ typed: PASSWORD }, true);
		const attempt = await signInWithPassword(EMAIL, PASSWORD, w.deps);
		expect(w.deps.old.move).not.toHaveBeenCalled();
		expect(w.store.size).toBe(0);
		await attempt.afterCode?.();
		expect(w.deps.old.move).toHaveBeenCalledTimes(1);
		expect(w.state.row).toHaveProperty("secret");
	});

	it("moves nothing after a wrong password", async () => {
		const w = world({ typed: PASSWORD });
		const attempt = await signInWithPassword(EMAIL, "Wrong horse 1", w.deps);
		expect(attempt).toEqual({ result: NO, afterCode: null });
		expect(w.deps.old.move).not.toHaveBeenCalled();
	});

	it("signs in with the secret when another tab moved the account after prelogin answered", async () => {
		const w = world({ typed: PASSWORD });
		w.deps.old.signIn.mockImplementationOnce(async () => {
			w.setPassword(await newPasswordText(PASSWORD, w.deps));
			return NO;
		});
		expect(await signIn(w)).toBe(OK);
		expect(w.deps.signIn).toHaveBeenCalledTimes(1);
		expect(w.deps.old.signIn).toHaveBeenCalledTimes(1);
		expect(w.deps.old.move).not.toHaveBeenCalled();
	});

	it("still signs in when the move fails, and tries it again at the next one", async () => {
		const w = world({ typed: PASSWORD });
		w.deps.old.move.mockRejectedValueOnce(refused("INTERNAL_SERVER_ERROR"));
		expect(await signIn(w)).toBe(OK);
		expect(w.store.size).toBe(0);
		expect(await signIn(w)).toBe(OK);
		expect(w.state.row).toHaveProperty("secret");
	});

	it("goes on after 3 seconds when the move gets no answer, or the library does not load", async () => {
		for (const hang of ["move", "library"] as const) {
			const w = world({ typed: PASSWORD });
			const never = () => new Promise<never>(() => {});
			if (hang === "move") w.deps.old.move.mockImplementation(never);
			else w.deps.primitives = never;
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			let done = false;
			const run = signIn(w).then((r) => {
				done = true;
				return r;
			});
			const waiting = () =>
				vi.getTimerCount() === 1 &&
				(hang === "library" || w.deps.old.move.mock.calls.length > 0);
			while (!waiting()) await new Promise(setImmediate);
			await vi.advanceTimersByTimeAsync(MOVE_WAIT_MS - 1);
			expect(done).toBe(false);
			await vi.advanceTimersByTimeAsync(1);
			expect(await run).toBe(OK);
			vi.useRealTimers();
		}
	});

	it("moves nothing when the two derivations differ", async () => {
		const w = world({ typed: PASSWORD });
		let runs = 0;
		w.deps.primitives = async () => ({
			...p,
			argon2id: (...a: Parameters<Primitives["argon2id"]>) => {
				const out = p.argon2id(...a);
				if (++runs === 2) out[0] = (out[0] ?? 0) ^ 1;
				return out;
			},
		});
		expect(await signIn(w)).toBe(OK);
		expect(w.deps.old.move).not.toHaveBeenCalled();
	});
});

describe("two tabs moving at once", () => {
	it("one moves it, the other finds it moved, and the password still signs in", async () => {
		const w = world({ typed: PASSWORD });
		// Both are told `old` before either moves.
		let told = 0;
		let release = () => {};
		const bothTold = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { fetch: ask } = w.deps;
		w.deps.fetch = (async (url: string, init?: RequestInit) => {
			const answer = await ask(url, init);
			if (!url.endsWith("/prelogin")) return answer;
			if (++told === 2) release();
			await bothTold;
			return answer;
		}) as typeof fetch;
		const both = await Promise.all([
			sessionSecret(ACCOUNT, PASSWORD, w.deps),
			sessionSecret(ACCOUNT, PASSWORD, w.deps),
		]);
		expect(w.deps.old.move).toHaveBeenCalledTimes(2);
		const { row } = w.state;
		const stored = row && "secret" in row ? row.secret : "none";
		expect(both).toEqual([stored, stored]);
		expect(await signIn(w)).toBe(OK);
	});
});

describe("a prompt inside the app", () => {
	it("sends the secret of a moved account, from prelogin and not the keys route", async () => {
		const w = world({ typed: PASSWORD });
		await signIn(w);
		w.sent.length = 0;
		const { row } = w.state;
		expect(await sessionSecret(ACCOUNT, PASSWORD, w.deps)).toBe(
			row && "secret" in row && row.secret,
		);
		expect(w.sent.map((s) => s.to)).toEqual([
			"/api/v1/me",
			"/api/v1/auth/prelogin",
		]);
	});

	it("asks prelogin about the address the account has now, and nothing when that is not known", async () => {
		const w = world({ typed: PASSWORD });
		await signIn(w);
		w.sent.length = 0;
		w.state.me = { ...ACCOUNT, email: "new@example.com" };
		await sessionSecret(ACCOUNT, PASSWORD, w.deps);
		expect(w.sent.at(-1)?.password).toContain("new@example.com");
		for (const other of [{ ...ACCOUNT, id: "user-2" }, { id: "user-1" }, {}]) {
			w.sent.length = 0;
			w.state.me = other;
			expect(await codeOf(sessionSecret(ACCOUNT, PASSWORD, w.deps))).toBe(
				"unavailable",
			);
			expect(w.sent.map((s) => s.to)).toEqual(["/api/v1/me"]);
		}
	});

	it("moves an account that has not, and says a wrong password is one", async () => {
		const w = world({ typed: PASSWORD });
		expect(await codeOf(sessionSecret(ACCOUNT, "Wrong horse 1", w.deps))).toBe(
			"wrongPassword",
		);
		expect(w.state.row).toEqual({ typed: PASSWORD });
		const secret = await sessionSecret(ACCOUNT, PASSWORD, w.deps);
		expect(w.state.row).toMatchObject({ secret });
	});

	it("words a move the server refused for another reason", async () => {
		const w = world({ typed: PASSWORD });
		w.deps.old.move.mockRejectedValueOnce(refused("TOO_MANY_REQUESTS"));
		expect(await codeOf(sessionSecret(ACCOUNT, PASSWORD, w.deps))).toBe(
			"rateLimited",
		);
		// This browser derived something else: nothing is wrong with the password.
		w.deps.old.move.mockRejectedValueOnce(
			Object.assign(new Error("no"), {
				data: { code: "BAD_REQUEST", problem: "credential_mismatch" },
			}),
		);
		expect(await codeOf(sessionSecret(ACCOUNT, PASSWORD, w.deps))).toBe(
			"unavailable",
		);
		w.deps.old.move.mockRejectedValueOnce(new TypeError("offline"));
		expect(await codeOf(sessionSecret(ACCOUNT, PASSWORD, w.deps))).toBe(
			"unavailable",
		);
	});
});

describe("an account the owner script put back on its typed password", () => {
	it("signs in here again and moves, although this browser signed in with a secret before", async () => {
		const w = world({ typed: PASSWORD });
		await signIn(w);
		await signIn(w);
		w.state.row = { typed: "Given by the owner 1" };
		expect(await signIn(w, "Given by the owner 1")).toBe(OK);
		expect(w.state.row).toHaveProperty("secret");
		expect(w.store.size).toBe(0);
	});
});

describe("an address that had no account", () => {
	it("is tried, signs up in the same browser and signs in", async () => {
		const w = world();
		expect(await signIn(w)).toBe(NO);
		expect(w.store.size).toBe(0);
		w.setPassword(await newPasswordText(PASSWORD, w.deps));
		expect(await signIn(w)).toBe(OK);
		expect(JSON.stringify(w.sent)).not.toContain(PASSWORD);
	});

	it("is not refused either when the account it gets is an old one", async () => {
		const w = world();
		await signIn(w);
		w.state.row = { typed: PASSWORD };
		expect(await signIn(w)).toBe(OK);
	});
});

describe("a moved account without keys", () => {
	it("is not taken for a keyed one after a sign-in, so its password changes the plain way", async () => {
		const w = world({ typed: PASSWORD });
		await signIn(w);
		await signIn(w);
		expect(await accountIsKeyed(EMAIL, { deps: w.deps })).toBe(false);
	});

	it("stops being a keyed one here once it was reset elsewhere", async () => {
		const w = world();
		const secretOf = (salt: string) =>
			deriveSignInSecret({ primitives: async () => p }, PASSWORD, {
				salt,
				memoryKiB: 65536,
				passes: 3,
			});
		const salt = toBase64Url(new Uint8Array(16).fill(8));
		w.state.row = { salt, secret: await secretOf(salt), keyed: true };
		await signIn(w);
		expect(await accountIsKeyed(EMAIL, { deps: w.deps })).toBe(true);
		// The admin's reset removed the keys and set another password form.
		w.setPassword(await newPasswordText(PASSWORD, w.deps));
		await signIn(w);
		expect(await accountIsKeyed(EMAIL, { deps: w.deps })).toBe(false);
	});
});

describe("a password with accents, spaces at the ends and 255 characters", () => {
	it("signs up, signs in and moves as the same password", async () => {
		const password = ` Ñandú É A1${"ü".repeat(243)} `;
		expect(password).toHaveLength(255);
		const fresh = world();
		fresh.setPassword(await newPasswordText(password, fresh.deps));
		expect(await signIn(fresh, password)).toBe(OK);
		expect(await signIn(fresh, password.trim())).toBe(NO);
		const old = world({ typed: password });
		expect(await signIn(old, password)).toBe(OK);
		expect(old.state.row).toHaveProperty("secret");
		expect(await signIn(old, password)).toBe(OK);
	});
});

describe("a new password", () => {
	it("is refused by the rules before anything is derived", async () => {
		const primitives = vi.fn(async () => p);
		for (const weak of ["Abcdef1", "Abcdefgh", `Aa1${"x".repeat(253)}`])
			expect(await codeOf(newPasswordText(weak, { primitives }))).toBe(
				"weakPassword",
			);
		expect(primitives).not.toHaveBeenCalled();
	});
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
		expect(signInStepOf(CODE)).toEqual({ status: "twoFactor" });
		expect(signInStepOf(OK)).toEqual({ status: "signedIn" });
	});
});
