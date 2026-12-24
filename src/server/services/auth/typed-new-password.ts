/**
 * TEMPORARY: whether a new password may still arrive as typed text.
 *
 * The web sends a credential text for every new password, so sign-up and the
 * reset refuse typed text. The password change still takes it from the phone
 * app's builds of today, for an account that has not moved, and stores it in
 * the old form (credential.ts). When the phone sends a credential text too,
 * this file goes, with its two uses in credential.ts and the typed half of
 * the contract's `newPasswordSchema`.
 */
/** Where a new password comes in. */
export type NewPasswordPath = "signUp" | "reset" | "change";

const TYPED_TEXT_ACCEPTED: readonly NewPasswordPath[] = ["change"];

export const acceptsTypedNewPassword = (path: NewPasswordPath): boolean =>
	TYPED_TEXT_ACCEPTED.includes(path);
