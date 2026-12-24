/**
 * What the server stores to check a sign-in, and the only module that makes,
 * reads or checks it (`account.password` of a credential account). better-auth
 * gets `hash` and `verify` from here, every service check goes through
 * `verify`, and nothing else imports better-auth's hash functions (a test
 * holds that).
 *
 *   <32 hex>:<128 hex>                          old: scrypt over the typed password
 *   rs2:argon2id:<KiB>:<passes>:<salt>:<hash>   derived on the device, no keys
 *   rs2:keys:<hash>                             derived, with a protection key
 *                                               set, which holds salt and strength
 *   rs2:none                                    signs nobody in
 *
 * `<hash>` is the hex SHA-256 of the 32-byte sign-in secret. The secret has the
 * full 256 bits, so no slow hash is needed: the slow one (Argon2id) ran on the
 * device. An old row sends whatever arrives through scrypt, so its stored value
 * is no password; the hash of a new row is no secret either.
 *
 * Anything that cannot be read is refused. Passwords, secrets and credential
 * texts never reach a log or an error message.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import {
	ARGON2_DEFAULT,
	type Credential,
	fromBase64Url,
	isSignInSecret,
	looksLikeCredentialText,
	parseCredentialText,
	SALT_BYTES,
	toBase64Url,
} from "@retrospend/crypto";
import { deriveSignInSecret } from "@retrospend/crypto/client";
import { TRPCError } from "@trpc/server";
import { hashPassword, verifyPassword } from "better-auth/crypto";
import { primitives } from "../protection-keys/recovery-digest";
import {
	acceptsTypedNewPassword,
	type NewPasswordPath,
} from "./typed-new-password";

declare const made: unique symbol;
/** A value for `account.password`. Only this module makes one, so a write cannot store anything else. */
export type StoredCredential = string & { readonly [made]: true };

const stored = (text: string) => text as StoredCredential;

/** An old row, for JavaScript and Postgres alike. */
export const OLD_FORM = "^[0-9a-f]{32}:[0-9a-f]{128}$";
const OLD = new RegExp(OLD_FORM);
const DERIVED =
	/^rs2:argon2id:(\d{1,7}):(\d{1,2}):([A-Za-z0-9_-]{22}):([0-9a-f]{64})$/;
const KEYED = /^rs2:keys:([0-9a-f]{64})$/;
/** No reader accepts it. What `hash` answers for a text that must not become a password. */
export const UNUSABLE = stored("rs2:none");

type Row =
	| { form: "old" }
	| { form: "argon2id"; kdf: Credential["kdf"]; hash: string }
	| { form: "keys"; hash: string }
	| { form: "unusable" };
export type StoredForm = Row["form"];

function readRow(value: string): Row {
	if (OLD.test(value)) return { form: "old" };
	const [, memory, passes, salt, derived] = DERIVED.exec(value) ?? [];
	if (salt !== undefined && derived !== undefined)
		return {
			form: "argon2id",
			kdf: { salt, memoryKiB: Number(memory), passes: Number(passes) },
			hash: derived,
		};
	const [, keyed] = KEYED.exec(value) ?? [];
	return keyed === undefined
		? { form: "unusable" }
		: { form: "keys", hash: keyed };
}

export const formOf = (value: string): StoredForm => readRow(value).form;

/** The salt and strength a client derives with, or null for a row that does not hold them. */
export function kdfOf(value: string): Credential["kdf"] | null {
	const row = readRow(value);
	return row.form === "argon2id" ? row.kdf : null;
}

/** The SHA-256 of a sign-in secret. Throws for any other text. */
function hashSecret(secret: string): Buffer {
	const bytes = isSignInSecret(secret) ? fromBase64Url(secret) : null;
	if (!bytes) throw new Error("Not a sign-in secret");
	return createHash("sha256").update(bytes).digest();
}

const derivedRow = ({ kdf, secret }: Credential): StoredCredential =>
	stored(
		`rs2:argon2id:${kdf.memoryKiB}:${kdf.passes}:${kdf.salt}:${hashSecret(secret).toString("hex")}`,
	);

/** What an account with a protection key set stores. Its salt and strength are the set's. */
export const keyedCredential = (secret: string): StoredCredential =>
	stored(`rs2:keys:${hashSecret(secret).toString("hex")}`);

/** The old form of a typed password: today's clients (typed-new-password.ts) and the owner script. */
export const oldCredential = async (
	password: string,
): Promise<StoredCredential> => stored(await hashPassword(password));

/**
 * The new form of a password the server itself made (the admin reset, the owner
 * script), derived as a device would. It blocks the thread for about 0.15 s.
 */
export async function serverMadeCredential(
	password: string,
): Promise<StoredCredential> {
	const p = await primitives();
	const kdf = {
		salt: toBase64Url(p.randomBytes(SALT_BYTES)),
		...ARGON2_DEFAULT,
	};
	const secret = await deriveSignInSecret({ primitives }, password, kdf);
	return derivedRow({ kdf, secret });
}

/**
 * Whether `text` is the credential of this very password, derived here from the
 * text's own salt and strength (it blocks the thread like the above). The move
 * of an old account has both at hand; nothing else ever does.
 */
export async function isCredentialOf(
	text: string,
	password: string,
): Promise<boolean> {
	const credential = parseCredentialText(text);
	if (!credential) return false;
	const { kdf, secret } = credential;
	const own = await deriveSignInSecret({ primitives }, password, kdf);
	return timingSafeEqual(hashSecret(own), hashSecret(secret));
}

/** The credential text sent to move an account is not the one of its password. Clients see `credential_mismatch`. */
export class CredentialMismatchError extends TRPCError {
	constructor() {
		super({
			code: "BAD_REQUEST",
			message: "The new credential does not match the password",
		});
	}
}

/**
 * Typed text came for an account that signs in with a derived secret. Not a
 * wrong password: clients see `typed_password_refused`, and no try is spent.
 */
export class TypedPasswordError extends TRPCError {
	constructor() {
		super({
			code: "BAD_REQUEST",
			message: "Your sign-in was updated. Reload the page and try again.",
		});
	}
}

/**
 * Refuses typed text for a row that takes only a derived secret. Call it before
 * a try is spent; `verify` refuses the text too, as a wrong password.
 */
export function refuseTypedText(value: string, text: string): void {
	const { form } = readRow(value);
	if (form !== "old" && !isSignInSecret(text)) throw new TypedPasswordError();
}

/**
 * Throws unless `text` can become a new password on `path`: a credential text,
 * or typed text while the path still takes it. A bare secret says nothing about
 * its salt, so nobody could derive it again, and a credential text that does
 * not parse is a client's mistake: neither is ever read as a typed password.
 */
export function checkNewPassword(
	text: string,
	path: NewPasswordPath,
): { derived: Credential | null } {
	const derived = parseCredentialText(text);
	if (derived) return { derived };
	if (isSignInSecret(text) || looksLikeCredentialText(text))
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "Choose another password",
		});
	if (!acceptsTypedNewPassword(path)) throw new TypedPasswordError();
	return { derived: null };
}

/** What to store for a new password. Throws what `checkNewPassword` does. */
export async function newCredential(
	text: string,
	path: NewPasswordPath,
): Promise<StoredCredential> {
	const { derived } = checkNewPassword(text, path);
	// TEMPORARY, with typed-new-password.ts: the one place typed text is stored.
	return derived ? derivedRow(derived) : oldCredential(text);
}

/**
 * The work of checking `text` against a new row: one SHA-256 for a secret or a
 * credential text, one scrypt for anything else. `hash` does the same for an
 * address with no account, so the time a sign-in takes does not tell them apart.
 */
async function newRowWork(text: string): Promise<Buffer | null> {
	if (isSignInSecret(text)) return hashSecret(text);
	const credential = parseCredentialText(text);
	if (credential) hashSecret(credential.secret);
	else await hashPassword(text);
	return null;
}

/**
 * better-auth's `password.hash`. It calls this to store a sign-up's password,
 * and to spend a check's work when the address has no account, so it cannot
 * throw: a text that is no new password gives `UNUSABLE`.
 */
export async function hash(text: string): Promise<StoredCredential> {
	const credential = parseCredentialText(text);
	if (credential) return derivedRow(credential);
	if (isSignInSecret(text) || looksLikeCredentialText(text)) {
		await newRowWork(text);
		return UNUSABLE;
	}
	const typed = await oldCredential(text);
	return acceptsTypedNewPassword("signUp") ? typed : UNUSABLE;
}

/** Whether `password`, as a client sent it, signs in to the account that stores `hash`. */
export async function verify(input: {
	hash: string;
	password: string;
}): Promise<boolean> {
	const row = readRow(input.hash);
	if (row.form === "old") return verifyPassword(input);
	const given = await newRowWork(input.password);
	if (!given || row.form === "unusable") return false;
	return timingSafeEqual(given, Buffer.from(row.hash, "hex"));
}

/** One password hash of work, for a request that must take as long whether or not the account exists. */
export async function spendHashWork(): Promise<void> {
	await hashPassword("no account has this password");
}
