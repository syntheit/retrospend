import { serverKey, sha256Hex } from "@/lib/origin-key";
import { destroyItem } from "@/lib/secure-items";
import { secureStore } from "@/lib/secure-store";

// The bearer token for API v1 lives in the platform keystore (iOS Keychain,
// Android Keystore), never in the SQLite cache and never in logs. The key
// carries a hash of the server's origin, so a token made for one server is
// never read back for, or sent to, another.

export interface TokenStore {
	/** Null when there is none. */
	get(): Promise<string | null>;
	/** For a token the server has just given for a sign-in: that is kept too, until `settle`. */
	set(token: string): Promise<void>;
	/** Whether the sign-in that gave this token is still to be settled. */
	isNew(token: string): Promise<boolean>;
	/** The account of the sign-in is on the phone: a later start is a plain one. */
	settle(): Promise<void>;
	/** Rejects when the token is still there. */
	clear(): Promise<void>;
}

export function tokenKey(baseUrl: string): string {
	return `retrospend.bearer.${serverKey(baseUrl)}`;
}

/** Names a token without holding it: kept beside who is signed in, to tell whose the token is (account-api.ts). */
export const tokenTag = (token: string): string =>
	sha256Hex(token).slice(0, 16);

/** The token is read from the keystore once per store, and kept while the store sets or clears it. */
export function createTokenStore(baseUrl: string): TokenStore {
	const key = tokenKey(baseUrl);
	const fresh = `retrospend.signedin.${serverKey(baseUrl)}`;
	let held: string | null = null;
	return {
		async get() {
			held ||= (await secureStore.getItemAsync(key).catch(() => null)) || null;
			return held;
		},
		async set(token) {
			// First: never a token the app may die with and forget how it came.
			await secureStore.setItemAsync(fresh, tokenTag(token));
			await secureStore.setItemAsync(key, token);
			held = token;
		},
		async isNew(token) {
			const tag = await secureStore.getItemAsync(fresh).catch(() => null);
			return tag === tokenTag(token);
		},
		settle: () => destroyItem(fresh),
		async clear() {
			held = null;
			// The mark last: never a token without it.
			await destroyItem(key);
			await destroyItem(fresh);
		},
	};
}
