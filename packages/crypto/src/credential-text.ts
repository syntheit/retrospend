// What a client sends where it sets a password (sign-up, reset, change and the
// move of an old account): one line of text with everything the server stores a
// sign-in form from. This is the one parser and printer; the web, the phone and
// the server all use it.
//
//   rsc1:argon2id:<memoryKiB>:<passes>:<salt>:<secret>
//
// The salt is 16 bytes and the secret is the sign-in secret derived with it
// (sign-in-secret.ts), both base64url. The label differs from the stored form's
// (services/auth/credential.ts), so a stored row sent back is not a credential.
//
// The text carries a secret: a field that holds it is named to match
// `password|authkey|totp`, and it never reaches a log or a message.
import { fromBase64Url } from "./base64url";
import { bad } from "./errors";
import { checkArgon2Params } from "./keys";
import { type Argon2Params, SALT_BYTES } from "./primitives";
import { isSignInSecret } from "./sign-in-secret";

const LABEL = "rsc1:";

/** The derivation values and the secret they gave. A `PasswordUnlock` fits as it is. */
export type Credential = {
	readonly kdf: Argon2Params & { salt: string };
	readonly secret: string;
};

/** Whether `text` claims to be a credential text. One that claims to and does not parse is refused, never read as a typed password. */
export const looksLikeCredentialText = (text: string): boolean =>
	text.startsWith(LABEL);

/** Null for anything `credentialText` would not have written, another strength included. */
export function parseCredentialText(text: string): Credential | null {
	const parts = text.split(":");
	const [, , memory = "", passes = "", salt = "", secret = ""] = parts;
	const credential = {
		kdf: { salt, memoryKiB: Number(memory), passes: Number(passes) },
		secret,
	};
	try {
		// One text per credential: extra parts, "+3", "03" and "3.0" do not print back.
		return credentialText(credential) === text ? credential : null;
	} catch {
		return null;
	}
}

/** The text to send. Throws `invalid_input` for a salt, strength or secret the server would refuse. */
export function credentialText({ kdf, secret }: Credential): string {
	const { memoryKiB, passes } = checkArgon2Params(kdf);
	if (fromBase64Url(kdf.salt)?.length !== SALT_BYTES) bad();
	if (!isSignInSecret(secret)) bad();
	return `${LABEL}argon2id:${memoryKiB}:${passes}:${kdf.salt}:${secret}`;
}
