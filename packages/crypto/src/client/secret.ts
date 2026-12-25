// The one place a typed password becomes what the server checks as "the
// password", on the web and on the phone: Argon2id over the password with the
// account's salt and strength, then the auth key as base64url.
//
// An account that has not moved yet signs in with typed text. The core says so
// (`old`) and stops: it never returns, stores or sends the typed text, whatever
// a server answers. What to do with `old` is the platform's: the web moves the
// account, the phone app shows a text.
//
// Downgrade: once a sign-in with a derived secret succeeded on this device (the
// `seen` record, records.ts; in a browser, an account known by its keys), `old`
// is refused instead of returned.
import { deriveMasterKey, masterSubkeys } from "../keys";
import { signInSecret } from "../sign-in-secret";
import {
	allowedParams,
	asKeyFlowError,
	type FlowPorts,
	type Kdf,
	KeyFlowError,
	lookupKdf,
	lookupSignIn,
	readSalt,
	secretBin,
} from "./flow";
import { recordCall, recordedKeySet, recordSignedIn } from "./records";

/**
 * What one Argon2id run over a typed password gives: the sign-in secret, and
 * the key that opens the account key's password wrap. Whoever holds one owns
 * it and wipes it; a wiped one opens nothing.
 */
export type PasswordUnlock = {
	readonly secret: string;
	readonly wrapKey: Uint8Array;
	/** The values it was derived with: a wrap made for others is another key set. */
	readonly kdf: Kdf;
	wipe(): void;
};

/**
 * Derives both halves of a password at once, so signing in and opening the
 * keys share the run. The master key and the auth key are wiped before this
 * returns, and everything is before it throws.
 */
export async function derivePasswordUnlock(
	ports: Pick<FlowPorts, "primitives" | "paint">,
	password: string,
	kdf: Kdf,
): Promise<PasswordUnlock> {
	// Checked before the library loads and before any work.
	const params = allowedParams(kdf);
	const salt = readSalt(kdf.salt);
	const p = await ports.primitives();
	const bin = secretBin(p);
	try {
		await ports.paint?.();
		const master = bin.keep(deriveMasterKey(p, password, salt, params));
		const { authKey, wrapKey } = masterSubkeys(p, master);
		bin.keep(authKey);
		const wipe = () => p.wipe(wrapKey);
		try {
			return { secret: signInSecret(authKey), wrapKey, kdf, wipe };
		} catch (error) {
			wipe();
			throw error;
		}
	} catch (error) {
		throw asKeyFlowError(error);
	} finally {
		bin.wipeAll();
	}
}

/** The sign-in secret alone. Every key made is wiped before this returns or throws. */
export async function deriveSignInSecret(
	ports: Pick<FlowPorts, "primitives" | "paint">,
	password: string,
	kdf: Kdf,
): Promise<string> {
	const unlock = await derivePasswordUnlock(ports, password, kdf);
	unlock.wipe();
	return unlock.secret;
}

/** How the account signs in: with a derived secret, or (not moved yet) with typed text, which the core never handles further. */
export type SignInAnswer =
	| {
			form: "secret";
			secret: string;
			/**
			 * Call it once a sign-in with this secret succeeded (after the two-factor
			 * code, when there is one), and never before: it writes the device's
			 * records. Throws KeyFlowError("unreadable") when they cannot be written.
			 */
			accepted(): Promise<void>;
	  }
	| { form: "old" };

/**
 * What to sign in or prove the password with. Throws KeyFlowError, and nothing
 * was sent but the prelogin call: `downgrade` for an address seen on Argon2id
 * that the server now calls old, `unreadable` when the record cannot be read,
 * `rateLimited` and `unavailable` for the server, `serverTooOld` for an answer
 * that is neither, `params` and `malformed` for values that are not safe to
 * derive from. A caller that goes on to open the keys passes `keep` and gets
 * the whole derivation, to wipe; without it only the text survives.
 */
export async function signInSecretFor(
	ports: Pick<FlowPorts, "primitives" | "paint" | "prelogin" | "records">,
	password: string,
	keep?: (unlock: PasswordUnlock) => void,
): Promise<SignInAnswer> {
	const { records } = ports;
	// Read first: without the record the defense cannot work.
	const seen = await recordCall(() => records.seen.has());
	const kdf = await lookupSignIn(ports);
	if (kdf === "old") {
		if (seen) throw new KeyFlowError("downgrade");
		return { form: "old" };
	}
	const unlock = await derivePasswordUnlock(ports, password, kdf);
	if (keep) keep(unlock);
	else unlock.wipe();
	return {
		form: "secret",
		secret: unlock.secret,
		accepted: () => recordSignedIn(records, kdf.salt),
	};
}

/**
 * Whether the signed-in account has protection keys: a password change then
 * rotates them. True from the record without asking the server (also when the
 * server now says otherwise), true and recorded when the keys route says so,
 * false when it says none. Throws KeyFlowError when it cannot be told.
 */
export async function accountIsKeyed(
	ports: Pick<FlowPorts, "lookup" | "records">,
): Promise<boolean> {
	if ((await recordedKeySet(ports.records)) !== null) return true;
	const kdf = await lookupKdf(ports);
	if (kdf === null) return false;
	await recordCall(() => ports.records.keys.set(kdf.salt));
	return true;
}
