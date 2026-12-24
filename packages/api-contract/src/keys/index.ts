// The shapes of key material on the wire. Every route that carries a sign-in
// secret, a public key, a wrap or the kdf parameters imports them from here.
// What holds them: keys.test.ts runs the schemas at and past each bound, and
// crypto-rules.test.ts pins the role list to the crypto package and fails when
// another api-contract file writes one of the brace quantifiers below.
import * as z from "zod";

/** 32 bytes as unpadded base64url (the sign-in secret, a public key). */
export const KEY_TEXT = /^[A-Za-z0-9_-]{43}$/;

/**
 * The credential text a client sends where it sets a password: the label, the
 * strength, the salt and the sign-in secret. @retrospend/crypto's
 * credential-text.ts owns the format; the server parses with it, and a server
 * test pins this pattern to what it prints.
 */
export const CREDENTIAL_TEXT =
	/^rsc1:argon2id:\d+:\d+:[A-Za-z0-9_-]{22}:[A-Za-z0-9_-]{43}$/;

/** The wrap text of a symmetric wrap; the server checks the bytes. */
export const WRAP_TEXT = /^[A-Za-z0-9_-]{1,512}$/;

/** A collection key id: 16 bytes as lowercase hex (pinned to @retrospend/crypto by a server test). */
export const KEY_ID_HEX = /^[0-9a-f]{32}$/;

/** The roles of the four wraps a new key set starts with. */
export const ENABLE_WRAP_ROLES = [
	"ak-password",
	"ak-recovery",
	"private-key",
	"collection-key",
] as const;

/**
 * The roles a stored wrap may be shown as when the caller proved the password
 * (POST /me/protection/keys/open). Never ak-recovery (its digest is shown
 * instead) and never a public-key wrap. The server's per-proof role list
 * (release.ts) starts from this one, and a server test pins the answer.
 */
export const OPEN_WRAP_ROLES = [
	"ak-password",
	"private-key",
	"collection-key",
] as const;
export type OpenWrapRole = (typeof OPEN_WRAP_ROLES)[number];

/**
 * The roles a stored wrap may be shown as when the caller holds a live reset
 * link and proved the recovery key (POST /auth/recovery/begin). Never
 * ak-password: a stolen link and key must not hand over the offline target
 * for the password. The server's per-proof role list (release.ts) is this one.
 */
export const RECOVERY_WRAP_ROLES = ["ak-recovery", "private-key"] as const;
export type RecoveryWrapRole = (typeof RECOVERY_WRAP_ROLES)[number];

/** What a client needs to turn a typed password into the sign-in secret. */
export const preloginKdfSchema = z
	.object({
		salt: z
			.string()
			.regex(/^[A-Za-z0-9_-]{22}$/)
			.meta({ description: "The 16-byte Argon2id salt, base64url." }),
		memoryKiB: z.int().min(1),
		passes: z.int().min(1),
	})
	.meta({ id: "PreloginKdf" });

export type PreloginKdf = z.infer<typeof preloginKdfSchema>;

/** A new sign-in secret and how it was derived, as one text (`credentialText` in @retrospend/crypto). */
export const credentialTextSchema = z.string().regex(CREDENTIAL_TEXT).meta({
	description:
		"The new sign-in secret and how it was derived: rsc1:argon2id:<memoryKiB>:<passes>:<salt>:<secret>, with a fresh 16-byte salt and the 32-byte auth key as base64url. Only 65536 KiB with 3 passes is accepted.",
});

export const enableWrapSchema = z
	.object({
		id: z.uuid().optional().meta({
			description:
				"A client-made id for the wrap; the server makes one when absent.",
		}),
		role: z.enum(ENABLE_WRAP_ROLES),
		targetId: z
			.string()
			.regex(/^[A-Za-z0-9_-]{1,64}$/)
			.meta({
				description:
					"What the wrap is bound to: your user id for ak-password, ak-recovery and private-key; for collection-key, the lowercase hex of the 16-byte key id (32 characters).",
			}),
		wrapped: z.string().regex(WRAP_TEXT).meta({
			description: "The wrapped key, base64url. The server never opens it.",
		}),
	})
	.refine(
		(wrap) => wrap.role !== "collection-key" || KEY_ID_HEX.test(wrap.targetId),
		{
			path: ["targetId"],
			message: "A collection key is named by the lowercase hex of its key id.",
		},
	)
	.meta({ id: "EnableProtectionWrap" });

/** A stored wrap as the server returns it to a caller that proved the password. */
export const openWrapSchema = z
	.object({
		id: z.uuid().meta({ description: "The wrap's id." }),
		role: z.enum(OPEN_WRAP_ROLES),
		targetId: z.string().min(1).max(64).meta({
			description:
				"What the wrap is bound to: your user id for ak-password and private-key; for collection-key, the lowercase hex of the key id.",
		}),
		wrapped: z.string().regex(WRAP_TEXT).meta({
			description: "The wrapped key, base64url. The server never opens it.",
		}),
	})
	.meta({ id: "ProtectionWrap" });
