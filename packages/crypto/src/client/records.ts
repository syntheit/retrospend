// What a device remembers about an account it signed in to, one owner for the
// web and the phone. Two records, each under a storage name of its own:
//
//   seen   This address signs in with Argon2id on this server. Written once a
//          sign-in with the derived secret succeeded, never on a prelogin
//          answer: every address gets one, those without an account too. With
//          it, a server that says `old` is refused (signInSecretFor). Only the
//          phone keeps it: a browser gets its page from that same server, so
//          there an account with keys is what counts as seen.
//   keys   This account has a protection key set: the salt of the set. Written
//          by turning on, by a password change of such an account and by an
//          answer of the keys route. With it, turning on is refused and a
//          password change rotates the keys. (Recovery starts from a link that
//          does not say whose it is; the keys route writes the record after.)
//
// The keys record used to hold "1", written on any kdf prelogin answered. A
// moved account and an unknown address get one too now, so "1" says nothing:
// it reads as no record, and the keys route decides and writes a new one.
//
// A reset somewhere else removes the keys and signs every device out. The next
// sign-in here then succeeds with another salt than the recorded set's, which
// is what drops the record, so nobody stays locked out of turning on or
// changing the password. (A set rotated elsewhere drops it too; the keys route
// writes it again.) A lying server can bring the same about with a salt of its
// own, so the phone's `forget` only marks the record while the account may be
// protected (apps/mobile/src/auth/sign-in-secret.ts).
import { fromBase64Url } from "../base64url";
import { SALT_BYTES } from "../primitives";
import { KeyFlowError } from "./flow";

/**
 * How a platform stores the two for one address on one server. A throw means
 * the store cannot be read or written, and the flows then refuse. A platform
 * whose store is only best effort (the web, where storage can be blocked)
 * catches that itself and answers as if there were no record.
 */
export interface DeviceRecords {
	seen: { has(): Promise<boolean>; set(): Promise<void> };
	keys: {
		/** The text as stored, whatever it is; null for none. */
		get(): Promise<string | null>;
		set(salt: string): Promise<void>;
		forget(): Promise<void>;
	};
}

/** Runs a read or write of a record; a throw becomes `unreadable`. */
export async function recordCall<T>(run: () => Promise<T>): Promise<T> {
	try {
		return await run();
	} catch {
		throw new KeyFlowError("unreadable");
	}
}

/** The salt of the key set this device knows the account by, or null. */
export async function recordedKeySet(
	records: Pick<DeviceRecords, "keys">,
): Promise<string | null> {
	const text = await recordCall(() => records.keys.get());
	return text !== null && fromBase64Url(text)?.length === SALT_BYTES
		? text
		: null;
}

/**
 * A sign-in with the secret derived from `salt` succeeded, or an account that
 * just signed in was moved to it: the address is seen on Argon2id, and a key
 * set recorded with another salt is not this account's any more.
 */
export async function recordSignedIn(
	records: DeviceRecords,
	salt: string,
): Promise<void> {
	await recordCall(() => records.seen.set());
	const keySet = await recordedKeySet(records);
	if (keySet !== null && keySet !== salt)
		await recordCall(() => records.keys.forget());
}
