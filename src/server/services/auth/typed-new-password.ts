/**
 * TEMPORARY: whether a new password may still arrive as typed text.
 *
 * Sign-up, the reset page and the password change of today's clients send
 * typed text. The server stores that in the old form (credential.ts), as it
 * always did. Once a client sends a credential text for one of these, its line
 * goes: `signUp` and `reset` with the web slice, `change` when both the web and
 * the phone have moved. With the last line this file goes too, with its three
 * uses in credential.ts and the typed half of the contract's
 * `newPasswordSchema`.
 */
const TYPED_TEXT_ACCEPTED = {
	signUp: true,
	reset: true,
	change: true,
} as const;

/** Where a new password comes in. */
export type NewPasswordPath = keyof typeof TYPED_TEXT_ACCEPTED;

export const acceptsTypedNewPassword = (path: NewPasswordPath): boolean =>
	TYPED_TEXT_ACCEPTED[path];
