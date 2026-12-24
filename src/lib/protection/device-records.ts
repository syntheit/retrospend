// This browser's two records of an address (what they mean and when they are
// written is @retrospend/crypto/client's records.ts), in localStorage under a
// SHA-256 of the address, so the browser never holds the address itself.
//
// Best effort, unlike the phone's: storage is blocked in some private windows,
// SubtleCrypto is missing on a page served over plain http, and a sign-in must
// work there. The checks that read the records are then off, never refusing.
import type { DeviceRecords } from "@retrospend/crypto/client";

export type RecordStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

const SEEN_PREFIX = "rs.argon2id.";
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
		prefix: string,
		run: (storage: RecordStorage, key: string) => T,
	): Promise<T | null> => {
		try {
			const hash = await hashOf(email);
			return storage && hash ? run(storage, prefix + hash) : null;
		} catch {
			return null;
		}
	};
	return {
		seen: {
			has: async () =>
				(await on(SEEN_PREFIX, (s, key) => s.getItem(key))) === "1",
			set: async () => {
				await on(SEEN_PREFIX, (s, key) => s.setItem(key, "1"));
			},
		},
		keys: {
			get: () => on(KEYS_PREFIX, (s, key) => s.getItem(key)),
			set: async (salt) => {
				await on(KEYS_PREFIX, (s, key) => s.setItem(key, salt));
			},
			forget: async () => {
				await on(KEYS_PREFIX, (s, key) => s.removeItem(key));
			},
		},
	};
}

/** Forgets both records of an address whose account was deleted: it is free for a new one. */
export async function forgetAddress(
	email: string,
	storage: RecordStorage | null = browserStorage(),
): Promise<void> {
	try {
		const hash = await hashOf(email);
		if (!hash) return;
		storage?.removeItem(SEEN_PREFIX + hash);
		storage?.removeItem(KEYS_PREFIX + hash);
	} catch {
		// Best effort, like the records themselves.
	}
}
