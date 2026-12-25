// What this browser remembers about an address, in localStorage under a SHA-256
// of it, so the browser never holds the address itself: whether the account has
// protection keys (what that means and when it is written is
// @retrospend/crypto/client's records.ts). The core's other record, an address
// seen on Argon2id, is the phone's: the server that could lie about it serves
// this page too, and an account the owner script put back on its typed password
// must be able to sign in here again.
//
// Best effort, unlike the phone's: storage is blocked in some private windows,
// SubtleCrypto is missing on a page served over plain http, and a sign-in must
// work there. The checks that read the record are then off, never refusing.
import type { DeviceRecords } from "@retrospend/crypto/client";

export type RecordStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

const KEYS_PREFIX = "rs.keyed.";

export const normalizeEmail = (email: string) => email.trim().toLowerCase();

export function browserStorage(): RecordStorage | null {
	try {
		return typeof localStorage === "undefined" ? null : localStorage;
	} catch {
		return null;
	}
}

async function hashOf(email: string): Promise<string | null> {
	const subtle = globalThis.crypto?.subtle;
	if (!subtle) return null;
	const digest = await subtle.digest(
		"SHA-256",
		new TextEncoder().encode(normalizeEmail(email)),
	);
	return Array.from(new Uint8Array(digest), (b) =>
		b.toString(16).padStart(2, "0"),
	).join("");
}

export function deviceRecords(
	storage: RecordStorage | null,
	email: string,
): DeviceRecords {
	const on = async <T>(
		run: (storage: RecordStorage, key: string) => T,
	): Promise<T | null> => {
		try {
			const hash = await hashOf(email);
			return storage && hash ? run(storage, KEYS_PREFIX + hash) : null;
		} catch {
			return null;
		}
	};
	const get = () => on((s, key) => s.getItem(key));
	const set = async (salt: string) => {
		await on((s, key) => s.setItem(key, salt));
	};
	const forget = async () => {
		await on((s, key) => s.removeItem(key));
	};
	return {
		// An account with keys has moved, so `old` is refused for it.
		seen: {
			has: async () => {
				const { recordedKeySet } = await import("@retrospend/crypto/client");
				return (await recordedKeySet({ keys: { get, set, forget } })) !== null;
			},
			set: async () => undefined,
		},
		keys: { get, set, forget },
	};
}

/** Forgets an address whose account was deleted: it is free for a new one. */
export async function forgetAddress(
	email: string,
	storage: RecordStorage | null = browserStorage(),
): Promise<void> {
	try {
		const hash = await hashOf(email);
		if (hash) storage?.removeItem(KEYS_PREFIX + hash);
	} catch {
		// Best effort, like the record itself.
	}
}
