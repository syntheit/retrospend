// The one place a typed password becomes what the server checks as "the
// password", on the web and on the phone.
//
// An account without keys signs in with what was typed. An account with keys
// signs in with its sign-in secret: Argon2id over the password with the
// account's salt and parameters, then the auth key as base64url.
//
// Downgrade: a server that answers "no keys" to an account that has them
// would get the typed password. Once the account has been seen keyed (the
// record), a null answer, an error or a missing route is refused and the
// typed password is never sent. Only an unrecorded account against a server
// with no route (a null answer) falls back. The record is written after the
// server's keyed answer was derived from; a refusal sends nothing anyway, so
// a refused first attempt needs no record.
import { deriveMasterKey, masterSubkeys } from "../keys";
import { signInSecret } from "../sign-in-secret";
import {
	allowedParams,
	asKeyFlowError,
	type FlowPorts,
	type Kdf,
	KeyFlowError,
	lookupKdf,
	readSalt,
	secretBin,
} from "./flow";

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

async function recorded(ports: FlowPorts): Promise<boolean> {
	try {
		return await ports.record.has();
	} catch {
		throw new KeyFlowError("unreadable");
	}
}

async function mark(ports: FlowPorts): Promise<void> {
	try {
		await ports.record.set();
	} catch {
		throw new KeyFlowError("unreadable");
	}
}

/**
 * The text to send as the password. Throws KeyFlowError, and the typed
 * password is never sent after a failure: `downgrade` for a recorded account
 * the server now says has no keys, `unreadable` when the record cannot be
 * read or written, `rateLimited` and `unavailable` for the server, `params`
 * and `malformed` for an answer that is not safe to derive from. A caller that
 * goes on to open the keys passes `keep` and gets the whole derivation, to
 * wipe; without it only the text survives.
 */
export async function signInSecretFor(
	ports: FlowPorts,
	password: string,
	keep?: (unlock: PasswordUnlock) => void,
): Promise<string> {
	// Nothing to derive; the server refuses an empty password either way.
	if (password === "") return password;
	// Read first: without the record the defense cannot work.
	const wasKeyed = await recorded(ports);
	const kdf = await lookupKdf(ports);
	if (kdf === null) {
		if (wasKeyed) throw new KeyFlowError("downgrade");
		return password;
	}
	const unlock = await derivePasswordUnlock(ports, password, kdf);
	try {
		await mark(ports);
	} catch (error) {
		unlock.wipe();
		throw error;
	}
	if (keep) keep(unlock);
	else unlock.wipe();
	return unlock.secret;
}

/**
 * Whether the account has keys, for a prompt that must not send a typed
 * password at all for such an account. True from the record without asking
 * the server (also when the server now says otherwise: sending nothing is the
 * safe answer), true and recorded when the server says keyed, false when it
 * says none. Throws KeyFlowError when it cannot be told.
 */
export async function accountIsKeyed(ports: FlowPorts): Promise<boolean> {
	if (await recorded(ports)) return true;
	const kdf = await lookupKdf(ports);
	if (kdf === null) return false;
	await mark(ports);
	return true;
}
