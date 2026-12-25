// What a web password prompt sends to the server as "the password": the ports
// (fetch and its errors, this browser's record, the primitives) and the words
// of the results. The flow itself (derive, the downgrade decision, changing the
// password of a keyed account) is @retrospend/crypto/client's, shared with the
// phone. password.ts builds the prompts from it.
//
// Nothing here sends typed text. An account that has not moved yet comes back
// as `old`, and old-account.ts is the one file that deals with it.
import { protectedPasswordMeetsRules } from "@retrospend/api-contract";
import type { Primitives } from "@retrospend/crypto";
import type {
	FlowPorts,
	RotatePorts,
	SignInAnswer,
} from "@retrospend/crypto/client";
import { generateId } from "~/lib/id";
import {
	browserStorage,
	deviceRecords,
	normalizeEmail,
	type RecordStorage,
} from "./device-records";

export type SignInSecretFailure =
	| "unavailable"
	| "downgrade"
	| "params"
	| "rateLimited"
	/** Only from a prompt of a signed-in account that has not moved: the move checks the password. */
	| "wrongPassword"
	/** A new password that breaks the rules: refused before anything is derived. */
	| "weakPassword";

/** Fixed text only: nothing typed, derived or stored ever lands in a message. */
export class SignInSecretError extends Error {
	constructor(readonly code: SignInSecretFailure) {
		super(code);
		this.name = "SignInSecretError";
	}
}

export type SignInSecretDeps = {
	fetch: typeof fetch;
	/** Null where storage is blocked: the record is then neither read nor written. */
	storage: RecordStorage | null;
	/** Lets the busy state paint before Argon2id blocks the main thread. */
	paint: () => Promise<void>;
	/** The primitives (the WebAssembly build by default); the tests wrap them to corrupt or watch a step. */
	primitives?: () => Promise<Primitives>;
};

export const REQUEST_TIMEOUT_MS = 15_000;

const paintFrame = (): Promise<void> =>
	new Promise((resolve) => {
		const next = () => setTimeout(resolve, 0);
		if (typeof requestAnimationFrame === "function")
			requestAnimationFrame(next);
		else next();
	});

export const defaults = (): SignInSecretDeps => ({
	fetch: (input, init) => fetch(input, init),
	storage: browserStorage(),
	paint: paintFrame,
});

// The shared flow loads when a prompt runs, not with the page.
export const loadCore = () => import("@retrospend/crypto/client");
export type Core = Awaited<ReturnType<typeof loadCore>>;

export const webPrimitives = async () =>
	(await import("@retrospend/crypto/web")).createWebPrimitives();

/**
 * Asks one of the two lookup routes and hands the answer to the core unread: a
 * 404 is `missing`, a rate limit or any other failure throws "rateLimited" or
 * "unavailable". What the body means is the core's, the same for the phone.
 */
async function ask(
	core: Core,
	deps: SignInSecretDeps,
	path: string,
	init: RequestInit,
): ReturnType<FlowPorts["lookup"]> {
	const fail = (code: "rateLimited" | "unavailable") =>
		new core.KeyFlowError(code);
	let res: Response;
	try {
		res = await deps.fetch(path, {
			credentials: "same-origin",
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			...init,
		});
	} catch {
		throw fail("unavailable");
	}
	if (res.status === 404) return { missing: true };
	if (res.status === 429) throw fail("rateLimited");
	if (!res.ok) throw fail("unavailable");
	try {
		return { body: await res.json() };
	} catch {
		throw fail("unavailable");
	}
}

export function flowPorts(
	core: Core,
	deps: SignInSecretDeps,
	email: string,
): FlowPorts {
	return {
		primitives: deps.primitives ?? webPrimitives,
		paint: deps.paint,
		prelogin: () =>
			ask(core, deps, "/api/v1/auth/prelogin", {
				method: "POST",
				headers: {
					accept: "application/json",
					"content-type": "application/json",
				},
				body: JSON.stringify({ email: normalizeEmail(email) }),
			}),
		lookup: () =>
			ask(core, deps, "/api/v1/me/protection/keys", {
				headers: { accept: "application/json" },
			}),
		records: deviceRecords(deps.storage, email),
	};
}

/** The signed-in account as this tab's cached session has it. */
export type SessionAccount = { id: string; email: string };

/**
 * The account's address now. Another tab or the phone may have changed it since
 * the session was cached, and prelogin answers made-up values for an address
 * that is no longer the account's, so the right password would be a wrong one.
 * Every signed-in prompt asks this right before it asks prelogin. Throws
 * KeyFlowError.
 */
export async function signedInEmail(
	core: Core,
	deps: SignInSecretDeps,
	account: SessionAccount,
): Promise<string> {
	const answer = await ask(core, deps, "/api/v1/me", {
		headers: { accept: "application/json" },
	});
	const { id, email } = asObject(answer.missing ? null : answer.body);
	if (id !== account.id || typeof email !== "string" || email === "")
		throw new core.KeyFlowError("unavailable");
	return email;
}

/** Words a flow failure as a sign-in secret failure. */
function secretError(core: Core, error: unknown): SignInSecretError {
	if (error instanceof SignInSecretError) return error;
	const { code } = core.asKeyFlowError(error);
	return new SignInSecretError(
		code === "params" || code === "downgrade" || code === "rateLimited"
			? code
			: "unavailable",
	);
}

/** Runs over the core, loaded now; whatever is thrown leaves as a SignInSecretError unless `fail` words it otherwise. */
export async function withCore<T>(
	run: (core: Core) => Promise<T>,
	fail: (core: Core, error: unknown) => Error = secretError,
): Promise<T> {
	let core: Core;
	try {
		core = await loadCore();
	} catch {
		throw new SignInSecretError("unavailable");
	}
	try {
		return await run(core);
	} catch (error) {
		throw fail(core, error);
	}
}

export type WebDeps = Partial<SignInSecretDeps>;

/**
 * What to sign `email` in with: the secret derived from the password with the
 * values prelogin gives, or `old`. Asks prelogin in signed-in prompts too.
 * Throws SignInSecretError.
 */
export function signInSecretFor(
	email: string,
	password: string,
	options: { deps?: WebDeps } = {},
): Promise<SignInAnswer> {
	const deps = { ...defaults(), ...options.deps };
	return withCore((core) =>
		core.signInSecretFor(flowPorts(core, deps, email), password),
	);
}

/**
 * Whether the signed-in account has protection keys, for the password change,
 * which then rotates them. True too when this browser knows the account by its
 * keys and the server now says otherwise. Throws SignInSecretError when the
 * server cannot be asked.
 */
export function accountIsKeyed(
	email: string,
	options: { deps?: WebDeps } = {},
): Promise<boolean> {
	const deps = { ...defaults(), ...options.deps };
	return withCore((core) => core.accountIsKeyed(flowPorts(core, deps, email)));
}

export type RotationFailure =
	| "wrongPassword"
	| "rateLimited"
	| "conflict"
	| "notOffered"
	| "params"
	| "downgrade"
	| "unavailable"
	/** The new password breaks the rules: refused before anything is derived. */
	| "weakPassword";

/** Fixed text only, like SignInSecretError: no key, secret or typed text in a message. */
export class PasswordRotationError extends Error {
	constructor(readonly code: RotationFailure) {
		super(code);
		this.name = "PasswordRotationError";
	}
}

export type Wire = { status: number; body: unknown };

const asObject = (v: unknown): Record<string, unknown> =>
	typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};

export async function post(
	core: Core,
	deps: SignInSecretDeps,
	path: string,
	body: unknown,
	idempotencyKey?: string,
): Promise<Wire> {
	try {
		const res = await deps.fetch(path, {
			method: "POST",
			credentials: "same-origin",
			headers: {
				accept: "application/json",
				"content-type": "application/json",
				...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
			},
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
		return { status: res.status, body: await res.json().catch(() => null) };
	} catch {
		throw new core.KeyFlowError("unavailable");
	}
}

/** The stable code of a refused answer; raw text from the server is never used. */
export const refusal = (core: Core, { status, body }: Wire) =>
	new core.KeyFlowError(core.classifyRefusal(status, asObject(body).code));

/**
 * The ports of a password change: the keys route, the two commit routes, the
 * record and the primitives. Exported for this file's tests, which run the
 * shared flow with cheaper parameters than the public function may.
 */
export function rotationPorts(
	core: Core,
	deps: SignInSecretDeps,
	email: string,
): RotatePorts {
	return {
		...flowPorts(core, deps, email),
		begin: async (body) => {
			const begin = await post(
				core,
				deps,
				"/api/v1/me/protection/password/begin",
				body,
			);
			if (begin.status !== 200) throw refusal(core, begin);
			return begin.body;
		},
		commit: async (body, idempotencyKey) => {
			const commit = await post(
				core,
				deps,
				"/api/v1/me/protection/password",
				body,
				idempotencyKey,
			);
			if (commit.status !== 200) throw refusal(core, commit);
		},
		newKey: generateId,
	};
}

/** Words a flow failure as a password change failure. */
export function rotationError(
	core: Core,
	error: unknown,
): PasswordRotationError {
	const { code } = core.asKeyFlowError(error);
	return new PasswordRotationError(
		code === "wrongPassword" ||
			code === "rateLimited" ||
			code === "conflict" ||
			code === "notOffered" ||
			code === "params" ||
			code === "downgrade"
			? code
			: "unavailable",
	);
}

/**
 * Changes the password of the signed-in account that has keys, entirely in
 * the browser: the server only ever sees the two sign-in secrets and the
 * rewrapped account key. A `conflict` (the keys changed under it) starts the
 * whole run again once, with a new Idempotency-Key (the shared flow's rule).
 * Throws PasswordRotationError.
 */
export async function rotatePassword(
	userId: string,
	email: string,
	current: string,
	next: string,
	options: { deps?: WebDeps } = {},
): Promise<void> {
	// A keyed account's password is never sent, so the server cannot refuse a
	// weak one: this is the only place the rules are enforced for it.
	if (!protectedPasswordMeetsRules(next))
		throw new PasswordRotationError("weakPassword");
	const deps: SignInSecretDeps = { ...defaults(), ...options.deps };
	let core: Core;
	try {
		core = await loadCore();
	} catch {
		throw new PasswordRotationError("unavailable");
	}
	try {
		await core.rotatePassword(rotationPorts(core, deps, email), {
			userId,
			current,
			next,
		});
	} catch (error) {
		throw rotationError(core, error);
	}
}
