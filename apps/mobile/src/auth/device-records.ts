// What this phone remembers in its keystore about signing in, so that a server
// cannot take it back (what the records mean and when they are written is
// @retrospend/crypto/client's records.ts). Three things found by the address, as
// that is all a signed-out phone has, and one found by the account id:
//
//   seen      this address signed in here with a derived secret
//   account   whose the address was here: a hash of the account (state.ts accountTag)
//   session   the session this phone has on the server was made that way
//   keys      this account has a key set: its salt
//
// A signed-in prompt goes by the session and the account id. The address it
// asks prelogin about comes fresh from the server (session-secret.ts), and a
// server that names another one must not find a phone that remembers nothing.
//
// The core forgets the key set when a sign-in used another salt. A lying server
// can bring that about, so here the record is only marked, and goes once the
// account is known not to be protected (protection/state.ts, where ON stays
// whatever a server answers).
//
// Earlier builds kept `retrospend_keyed_...` by the address. Nothing reads it:
// the keys route decides, and the next sign-in removes it.
import type { DeviceRecords } from "@retrospend/crypto/client";
import { accountScope } from "@/data/scope";
import { originOf, sha256Hex } from "@/lib/origin-key";
import { secureStore } from "@/lib/secure-store";
import {
	accountTag,
	type Protection,
	protectionState,
} from "@/protection/state";

/** The small part of the keystore this needs. */
export interface KeyedStore {
	getItemAsync(key: string): Promise<string | null>;
	setItemAsync(key: string, value: string): Promise<void>;
	deleteItemAsync(key: string): Promise<void>;
}

export interface RecordDeps {
	store: KeyedStore;
	/** The state owner's answer for an account, by its scope (tests pass their own). */
	protection?: (scope: string) => Promise<Protection>;
}

export type SignedIn = { baseUrl: string; userId: string };

/**
 * A keystore key: a hash of the server origin and whose record it is, so
 * neither is written. SecureStore keys allow letters, digits, ".", "-" and "_".
 */
const keyOf = (name: string, baseUrl: string, whose: string) =>
	`retrospend_${name}_${sha256Hex(`${originOf(baseUrl)}\n${whose}`).slice(0, 32)}`;
const seenKey = (baseUrl: string, email: string) =>
	keyOf("argon2id", baseUrl, email.trim().toLowerCase());
const accountKey = (baseUrl: string, email: string) =>
	keyOf("account", baseUrl, email.trim().toLowerCase());
const sessionKey = (baseUrl: string) => keyOf("argon2id_session", baseUrl, "");
const setKey = ({ baseUrl, userId }: SignedIn) =>
	keyOf("keyset", baseUrl, userId);

/** Behind the salt of a key set: a later sign-in used another salt. Not a base64url character. */
const DOUBTED = "?";

const protectionOf = (
	{ baseUrl, userId }: SignedIn,
	{ protection = protectionState.load }: Pick<RecordDeps, "protection">,
) => protection(accountScope(baseUrl, userId));

/** Whether the account has to be treated as protected: it is, or the phone cannot tell. Such an account has keys, whatever a server says. */
export const mayBeProtected = async (
	account: SignedIn,
	deps: Pick<RecordDeps, "protection">,
): Promise<boolean> => (await protectionOf(account, deps)) !== "unprotected";

/**
 * The records as the shared core asks for them. A store that cannot be read or
 * written throws, and the flows then refuse. `userId` where someone is signed
 * in; a sign-in learns it at its end and says so with `belongsTo`. Until then
 * the key set is neither found nor changed.
 */
export function deviceRecords(
	account: { baseUrl: string; email?: string; userId?: string },
	deps: RecordDeps,
): DeviceRecords & { belongsTo(userId: string | undefined): void } {
	const { baseUrl, email } = account;
	const { store } = deps;
	let { userId } = account;
	const has = async (key: string) => (await store.getItemAsync(key)) !== null;
	return {
		belongsTo: (id) => {
			userId = id;
		},
		seen: {
			has: async () =>
				(email !== undefined && (await has(seenKey(baseUrl, email)))) ||
				(userId !== undefined && (await has(sessionKey(baseUrl)))),
			set: async () => {
				if (email !== undefined) {
					const address = email.trim().toLowerCase();
					await store.setItemAsync(seenKey(baseUrl, email), "1");
					await store.deleteItemAsync(keyOf("keyed", baseUrl, address));
				}
				await store.setItemAsync(sessionKey(baseUrl), "1");
			},
		},
		keys: {
			get: async () => {
				if (!userId) return null;
				const who = { baseUrl, userId };
				const text = await store.getItemAsync(setKey(who));
				if (!text?.endsWith(DOUBTED)) return text;
				if (await mayBeProtected(who, deps))
					return text.slice(0, -DOUBTED.length);
				await store.deleteItemAsync(setKey(who));
				return null;
			},
			set: async (salt) => {
				if (!userId) throw new Error("nobody is signed in");
				await store.setItemAsync(setKey({ baseUrl, userId }), salt);
			},
			forget: async () => {
				if (!userId) return;
				const key = setKey({ baseUrl, userId });
				const text = await store.getItemAsync(key);
				if (text !== null && !text.endsWith(DOUBTED))
					await store.setItemAsync(key, text + DOUBTED);
			},
		},
	};
}

/**
 * The server says this address is `userId`'s.
 *
 * `by` the person, who typed it to sign in: where it was another account's that
 * is protected here, a server may have made that up to be sent new entries, so
 * the new one counts as protected too. An account that was deleted and made anew
 * elsewhere looks the same: the unlock screen is the way on for both, with its
 * question before anything is sent (endProtection.ts). Rejects when it cannot be
 * kept, and the sign-in does not stand.
 *
 * `by` the server, for whoever is signed in, whose address may have changed: it
 * can name any, so what is noted of a protected account stays.
 */
export async function noteAddress(
	{ baseUrl, userId, email }: SignedIn & { email: string },
	by: "person" | "server",
): Promise<void> {
	const key = accountKey(baseUrl, email);
	const scope = accountScope(baseUrl, userId);
	const mine = accountTag(scope);
	const before = await secureStore.getItemAsync(key);
	if (before === mine) return;
	// One that cannot be told counts as protected.
	if (before && (await protectionState.loadTagged(before)) !== "unprotected") {
		if (by === "server") return;
		await protectionState.holdAsProtected(scope);
	}
	await secureStore.setItemAsync(key, mine);
}

/** Forgets the key set, once the person themself ended protection on this phone. */
export async function forgetKeySet(
	account: SignedIn,
	store: KeyedStore = secureStore,
): Promise<void> {
	await store.deleteItemAsync(setKey(account));
}

/** Forgets all of it, for an account that was deleted: its address is free for a new one. */
export async function forgetAccount(
	account: SignedIn & { email: string },
	store: KeyedStore = secureStore,
): Promise<void> {
	await forgetKeySet(account, store);
	await store.deleteItemAsync(seenKey(account.baseUrl, account.email));
	await store.deleteItemAsync(accountKey(account.baseUrl, account.email));
	await store.deleteItemAsync(sessionKey(account.baseUrl));
}
