/**
 * What a client asks before signing in: how to turn the typed password into
 * the sign-in secret.
 *
 *   an account with a protection key set   argon2id, with the set's salt and strength
 *   an account that has moved              argon2id, with the stored row's
 *   an account that has not                old, with no kdf: it sends what was typed
 *   no account, or no usable password      argon2id, with a made-up salt
 *
 * The made-up salt is a keyed hash of the address, so it stays the same and
 * nobody without the server's secret can tell it from a real one. It is worked
 * out for every address, and every address runs the same one query. So an
 * unknown address looks like a moved account, with keys or without. `old` does
 * say that an account exists (sign-up says so too) and has not moved.
 *
 * It runs on the owner connection, like the sign-in lookup better-auth makes
 * for the same address: there is no session yet, so the user-scoped client
 * cannot be built, and the key set is protected by row-level security that a
 * caller without a session cannot satisfy. A SECURITY DEFINER function would
 * give the same rows to the same owner connection (the app role never runs
 * this) and add a migration, a grant and a definer-catalog entry for nothing.
 * What leaves is the public salt and the parameters, never a wrap or a hash.
 */
import type { PreloginKdf, PreloginResult } from "@retrospend/api-contract";
import { ARGON2_DEFAULT, SALT_BYTES, toBase64Url } from "@retrospend/crypto";
import { db } from "~/server/db";
import { keyedHash } from "~/server/lib/keyed-hash";
import { formOf, kdfOf } from "../auth/credential";

type Row = {
	kdfSalt: Uint8Array | null;
	kdfMemoryKiB: number | null;
	kdfPasses: number | null;
	password: string | null;
};

/** The address as sign-up stores it: lowercased and trimmed. The one place that says so. */
export const normalizeEmail = (email: string): string =>
	email.trim().toLowerCase();

/** What an address with no account answers, the same every time. */
function madeUpKdf(address: string): PreloginKdf {
	const digest = Buffer.from(keyedHash("preloginSalt", address), "hex");
	return {
		salt: toBase64Url(digest.subarray(0, SALT_BYTES)),
		...ARGON2_DEFAULT,
	};
}

function keySetKdf(row: Row): PreloginKdf | null {
	if (!row.kdfSalt || row.kdfMemoryKiB === null || row.kdfPasses === null)
		return null;
	return {
		salt: toBase64Url(Uint8Array.from(row.kdfSalt)),
		memoryKiB: row.kdfMemoryKiB,
		passes: row.kdfPasses,
	};
}

export async function readPrelogin(email: string): Promise<PreloginResult> {
	const address = normalizeEmail(email);
	const madeUp = madeUpKdf(address);
	const [row] = await db.$queryRaw<Row[]>`
		SELECT s."kdfSalt", s."kdfMemoryKiB", s."kdfPasses", a."password"
		FROM (SELECT ${address}::text AS "email") q
		LEFT JOIN "user" u ON u."email" = q."email"
		LEFT JOIN "protection_key_set" s ON s."userId" = u."id"
		LEFT JOIN "account" a ON a."userId" = u."id" AND a."providerId" = 'credential'`;
	const keyed = row ? keySetKdf(row) : null;
	if (!keyed && row?.password && formOf(row.password) === "old")
		return { signIn: "old", kdf: null };
	const own = row?.password ? kdfOf(row.password) : null;
	return { signIn: "argon2id", kdf: keyed ?? own ?? madeUp };
}
