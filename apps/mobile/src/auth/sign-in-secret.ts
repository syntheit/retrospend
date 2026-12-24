// The phone's side of "typed password to what the server checks". The flow
// itself (derive, the downgrade decision, changing the password of a keyed
// account) is @retrospend/crypto/client's, shared with the web; this file
// fills in its ports: the typed API client and its errors, this phone's two
// records of an account (the keystore), the native primitives, and the words
// of the phone's results.
//
// No typed password leaves the phone, whatever a server answers. Sign-in and
// every prompt go through resolveSignInSecret, which gives the derived secret
// or a reason; a new password goes as newPasswordText's credential text. The
// type says so: there is no result that holds what was typed.
// test/lying-server.test.tsx holds it for every screen.
import type { RetrospendClient } from "@retrospend/api-client";
import {
	passwordMeetsRules,
	protectedPasswordMeetsRules,
} from "@retrospend/api-contract";
import type { Primitives } from "@retrospend/crypto";
import {
	type AdoptKeys,
	accountIsKeyed,
	classifyRefusal,
	type DeviceRecords,
	type FlowPorts,
	type KeyFlowCode,
	KeyFlowError,
	makeCredential,
	type OpenPorts,
	type PasswordUnlock,
	type RotatePorts,
	rotatePassword as rotateKeyedPassword,
	signInSecretFor,
} from "@retrospend/crypto/client";
import { getPrimitives } from "@/crypto/native";
import { accountScope } from "@/data/scope";
import { originOf, sha256Hex } from "@/lib/origin-key";
import { secureStore } from "@/lib/secure-store";
import { type Protection, protectionState } from "@/protection/state";

export type SecretFailure =
	| "network"
	| "rateLimited"
	/** The answer is not safe to derive from, or calls an account old that this phone signed in to with a derived secret. */
	| "protectionRefused"
	/** The account still signs in with the typed password: one sign-in on the web first (NotReadyNotice). */
	| "notMoved"
	| "serverTooOld"
	| "unknown";
export type SecretResult =
	| {
			ok: true;
			secret: string;
			/** Sign-in only: call it once the whole sign-in stands, the two-factor code included. It writes this phone's records, and throws when it cannot. */
			accepted: () => Promise<void>;
	  }
	| { ok: false; reason: SecretFailure };

/** The small part of the keystore this needs. */
export interface KeyedStore {
	getItemAsync(key: string): Promise<string | null>;
	setItemAsync(key: string, value: string): Promise<void>;
	deleteItemAsync(key: string): Promise<void>;
}

export interface SecretDeps {
	store: KeyedStore;
	primitives: () => Promise<Primitives>;
	/** The state owner's answer for an account, by its scope (tests pass their own). */
	protection?: (scope: string) => Promise<Protection>;
}

const defaultDeps: SecretDeps = {
	store: secureStore,
	primitives: getPrimitives,
};

type Address = { baseUrl: string; email: string };
/** `userId` where someone is signed in; at a sign-in nobody can say yet. */
type Account = Address & { userId?: string };

/**
 * The keystore keys of an email on a server: a hash of the server origin and
 * the lowercased email, so the address itself is never written. SecureStore
 * keys allow letters, digits, ".", "-" and "_".
 */
function recordKeys({ baseUrl, email }: Address) {
	const id = sha256Hex(
		`${originOf(baseUrl)}\n${email.trim().toLowerCase()}`,
	).slice(0, 32);
	return { seen: `retrospend_argon2id_${id}`, keys: `retrospend_keyed_${id}` };
}

/** Behind the salt of a key set: a later sign-in used another salt. Not a base64url character. */
const DOUBTED = "?";

/**
 * This phone's two records of an account (what they mean and when they are
 * written is @retrospend/crypto/client's records.ts), in the keystore. A store
 * that cannot be read or written throws, and the flows then refuse.
 *
 * The core forgets the key set when a sign-in used another salt. A lying server
 * can bring that about, so here the record is only marked, and goes once the
 * account is known not to be protected (protection/state.ts, where ON stays
 * whatever a server answers). While it is ON or cannot be told, the account
 * keeps counting as one with keys.
 */
export function deviceRecords(
	account: Account,
	{
		store,
		protection = protectionState.load,
	}: Pick<SecretDeps, "store" | "protection">,
): DeviceRecords {
	const key = recordKeys(account);
	return {
		seen: {
			has: async () => (await store.getItemAsync(key.seen)) !== null,
			set: () => store.setItemAsync(key.seen, "1"),
		},
		keys: {
			get: async () => {
				const text = await store.getItemAsync(key.keys);
				if (!text?.endsWith(DOUBTED)) return text;
				const { baseUrl, userId } = account;
				if (
					userId &&
					(await protection(accountScope(baseUrl, userId))) === "unprotected"
				) {
					await store.deleteItemAsync(key.keys);
					return null;
				}
				return text.slice(0, -DOUBTED.length);
			},
			set: (salt) => store.setItemAsync(key.keys, salt),
			forget: async () => {
				const text = await store.getItemAsync(key.keys);
				if (text !== null && !text.endsWith(DOUBTED))
					await store.setItemAsync(key.keys, text + DOUBTED);
			},
		},
	};
}

/** Forgets the key set, once the person themself ended protection on this phone. */
export async function forgetKeySet(
	address: Address,
	{ store }: Pick<SecretDeps, "store"> = defaultDeps,
): Promise<void> {
	await store.deleteItemAsync(recordKeys(address).keys);
}

/** Forgets both records, for an account that was deleted: its address is free for a new one. */
export async function forgetKeyed(
	baseUrl: string,
	email: string,
	deps: Pick<SecretDeps, "store"> = defaultDeps,
): Promise<void> {
	await forgetKeySet({ baseUrl, email }, deps);
	await deps.store.deleteItemAsync(recordKeys({ baseUrl, email }).seen);
}

/** Asks one of the two lookup routes; the answer comes back unread, and the shared core reads it the same way the web does. */
export type KdfLookup = () => Promise<unknown>;

/** Signed in: GET /api/v1/me/protection/keys (404 when the account has none). */
export function keysLookup(api: RetrospendClient): KdfLookup {
	return () => api.protection.keys();
}

export function statusOf(error: unknown): number | null {
	const status = (error as { status?: unknown } | null)?.status;
	return typeof status === "number" ? status : null;
}

/** The lookup as a port: a missing route (404) is `missing`, the answer is handed over unread. */
export function lookupPort(lookup: KdfLookup): FlowPorts["lookup"] {
	return async () => {
		try {
			return { body: await lookup() };
		} catch (error) {
			const status = statusOf(error);
			if (status === 404) return { missing: true };
			throw new KeyFlowError(status === 429 ? "rateLimited" : "unavailable");
		}
	};
}

const SECRET_FAILURES: Record<KeyFlowCode, SecretFailure> = {
	downgrade: "protectionRefused",
	notMoved: "notMoved",
	serverTooOld: "serverTooOld",
	rateLimited: "rateLimited",
	unavailable: "network",
	params: "protectionRefused",
	malformed: "protectionRefused",
	// The record cannot be read: nothing is sent.
	unreadable: "unknown",
	wrongPassword: "unknown",
	conflict: "unknown",
	notOffered: "unknown",
	// Enable and recovery codes: no sign-in or rotation call can produce them.
	wrongCode: "unknown",
	sessionNotFresh: "unknown",
	readBackFailed: "unknown",
	notFound: "unknown",
	serverError: "unknown",
	keyReused: "unknown",
	typo: "unknown",
	wrongRecoveryKey: "unknown",
	tokenExpired: "unknown",
	recoveryUnavailable: "unknown",
	unconfirmed: "unknown",
	failed: "unknown",
};

const failureOf = (error: unknown): KeyFlowCode =>
	error instanceof KeyFlowError ? error.code : "failed";

/**
 * Whether the signed-in account has protection keys, so that a password change
 * rotates them: true when this phone recorded them or the keys route says so
 * (then it is recorded too), false when the server says it has none, null when
 * that cannot be told: the caller sends nothing in that case.
 */
export async function isKeyedAccount(
	input: Address & { userId: string; lookup: KdfLookup },
	deps: SecretDeps = defaultDeps,
): Promise<boolean | null> {
	try {
		return await accountIsKeyed({
			lookup: lookupPort(input.lookup),
			records: deviceRecords(input, deps),
		});
	} catch {
		return null;
	}
}

/**
 * What to send as the password for `email` on `baseUrl`: the secret derived
 * with the values prelogin gives, or a reason and nothing to send. Never logs
 * or stores the password, the secret or the email (only the hashed records).
 */
export async function resolveSignInSecret(
	input: Address & {
		password: string;
		/** Prelogin for this email, signed in or not. */
		prelogin: KdfLookup;
		/** Sign-in only: takes (and wipes) the derivation, to open the keys with it afterward. */
		keep?: (unlock: PasswordUnlock) => void;
	},
	deps: SecretDeps = defaultDeps,
): Promise<SecretResult> {
	try {
		const answer = await signInSecretFor(
			{
				primitives: deps.primitives,
				prelogin: lookupPort(input.prelogin),
				records: deviceRecords(input, deps),
			},
			input.password,
			input.keep,
		);
		if (answer.form === "old") return { ok: false, reason: "notMoved" };
		return { ok: true, secret: answer.secret, accepted: answer.accepted };
	} catch (error) {
		return { ok: false, reason: SECRET_FAILURES[failureOf(error)] };
	}
}

/**
 * A new password for an account without keys, as the credential text the server
 * stores it from. The server never sees the password, so this is where the
 * rules hold.
 */
export async function newPasswordText(
	password: string,
	deps: Pick<SecretDeps, "primitives"> = defaultDeps,
): Promise<
	{ ok: true; text: string } | { ok: false; reason: "weakPassword" | "unknown" }
> {
	if (!passwordMeetsRules(password))
		return { ok: false, reason: "weakPassword" };
	try {
		return { ok: true, text: (await makeCredential(deps, password)).text };
	} catch {
		return { ok: false, reason: "unknown" };
	}
}

/** Why a password change for a keyed account did not happen. */
export type RotateFailure =
	| "wrongPassword"
	| "rateLimited"
	| "network"
	| "keysMissing"
	| "protectionRefused"
	| "conflict"
	/** The new password breaks the rules: refused before anything is derived. */
	| "weakPassword"
	/** The server does not offer Advanced protection (501) any more. */
	| "unavailable"
	| "unknown";
export type RotateResult = { ok: true } | { ok: false; reason: RotateFailure };

const ROTATE_FAILURES: Record<KeyFlowCode, RotateFailure> = {
	wrongPassword: "wrongPassword",
	rateLimited: "rateLimited",
	unavailable: "network",
	downgrade: "keysMissing",
	notMoved: "unknown",
	serverTooOld: "unknown",
	params: "protectionRefused",
	malformed: "protectionRefused",
	conflict: "conflict",
	notOffered: "unavailable",
	unreadable: "unknown",
	// Enable and recovery codes: no rotation call can produce them.
	wrongCode: "unknown",
	sessionNotFresh: "unknown",
	readBackFailed: "unknown",
	notFound: "unknown",
	serverError: "unknown",
	keyReused: "unknown",
	typo: "unknown",
	wrongRecoveryKey: "unknown",
	tokenExpired: "unknown",
	recoveryUnavailable: "unknown",
	unconfirmed: "unknown",
	failed: "unknown",
};

/** The routes a rotation calls: the two of the change, and keys/open to fill an empty key holder. */
export type RotateApi = Pick<
	RetrospendClient["protection"],
	"beginPasswordRotation" | "rotatePassword" | "openKeys"
>;

export interface RotateInput {
	api: RotateApi;
	baseUrl: string;
	email: string;
	/** The account id: the wrap is bound to it. */
	userId: string;
	current: string;
	next: string;
	lookup: KdfLookup;
	/** A fresh Idempotency-Key for each commit. */
	newKey: () => string;
	/** The phone's key holder, when it is empty: the change fills it. */
	adopt?: AdoptKeys;
}

/** A call's refusal as a KeyFlowError, from the problem's status and code only: server text is never used. */
export async function call<T>(run: () => Promise<T>): Promise<T> {
	try {
		return await run();
	} catch (error) {
		throw new KeyFlowError(
			classifyRefusal(
				statusOf(error),
				(error as { code?: unknown } | null)?.code,
			),
		);
	}
}

/** How long a request of the recovery, Make new key and enable flows may take before it counts as a lost answer. Argon2id is not in it. */
export const REQUEST_TIMEOUT_MS = 30_000;

/**
 * Gives a request a time limit: the one place the phone bounds the network
 * part of the recovery, Make new key and enable flows (the client has no
 * timeout of its own, and Android's default read timeout is unlimited). A
 * request with no answer by then is aborted and rejects as `unavailable`, the
 * same as a lost connection. The late answer of an aborted request is ignored.
 * Every network call a locked sheet waits on goes through here (a test lists
 * the callers). A refusal is passed on as it came; `callWithTimeout` words it.
 */
export function withTimeout<T>(
	run: (options: { signal: AbortSignal }) => Promise<T>,
	ms: number = REQUEST_TIMEOUT_MS,
): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const controller = new AbortController();
		const timer = setTimeout(() => {
			controller.abort();
			reject(new KeyFlowError("unavailable"));
		}, ms);
		run({ signal: controller.signal }).then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(error: unknown) => {
				clearTimeout(timer);
				reject(error);
			},
		);
	});
}

/** `withTimeout` for a call whose refusal becomes a KeyFlowError (`call`). */
export function callWithTimeout<T>(
	run: (options: { signal: AbortSignal }) => Promise<T>,
	ms: number = REQUEST_TIMEOUT_MS,
): Promise<T> {
	return withTimeout((o) => call(() => run(o)), ms);
}

/** keys/open as a port: the one way the phone proves the password and gets its wraps. */
export const openPort = (
	api: Pick<RetrospendClient["protection"], "openKeys">,
): Pick<OpenPorts, "open"> => ({
	open: (body) => callWithTimeout((o) => api.openKeys(body, o)),
});

function rotatePorts(input: RotateInput, deps: SecretDeps): RotatePorts {
	return {
		primitives: deps.primitives,
		lookup: lookupPort(input.lookup),
		records: deviceRecords(input, deps),
		begin: (body) => call(() => input.api.beginPasswordRotation(body)),
		commit: async (body, idempotencyKey) => {
			await call(() =>
				input.api.rotatePassword(body, { context: { idempotencyKey } }),
			);
		},
		newKey: input.newKey,
		...(input.adopt && {
			fill: { ...openPort(input.api), adopt: input.adopt },
		}),
	};
}

/**
 * Changes the password of an account with protection keys, on this phone (the
 * flow is @retrospend/crypto/client's). A conflict (the keys changed between
 * the two calls) starts over once with a new key; a second one is returned.
 * The account stays recorded as keyed.
 */
export async function rotatePassword(
	input: RotateInput,
	deps: SecretDeps = defaultDeps,
): Promise<RotateResult> {
	// A keyed account's password is never sent, so the server cannot refuse a
	// weak one: this is the only place the rules are enforced for it.
	if (!protectedPasswordMeetsRules(input.next))
		return { ok: false, reason: "weakPassword" };
	try {
		await rotateKeyedPassword(rotatePorts(input, deps), {
			userId: input.userId,
			current: input.current,
			next: input.next,
		});
		return { ok: true };
	} catch (error) {
		return { ok: false, reason: ROTATE_FAILURES[failureOf(error)] };
	}
}
