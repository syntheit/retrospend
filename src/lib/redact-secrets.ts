/**
 * The one list of field names that hold a secret: what a person typed or the
 * credential derived from it (currentPassword, newPassword, password), the
 * sign-in secret (authKey) and a one-time code (totpCode). A new field with one
 * must match. Wraps and public keys are ciphertext and public values.
 */
const SECRET_FIELD = /password|authkey|totp/i;

/** Stands in for a secret. */
export const REDACTED = "[redacted]";

/**
 * The value with every secret field, at any depth, replaced by a marker. For
 * what must not keep a secret: the stored fingerprint of a request, and the
 * tRPC client's log in the browser console. `also` names more fields, for one
 * caller only.
 */
export function redactSecrets(value: unknown, also?: RegExp): unknown {
	const inside = (v: unknown) => redactSecrets(v, also);
	if (Array.isArray(value)) return value.map(inside);
	// Only plain objects: a File, a Date or an Error stays as it is.
	const proto =
		value && typeof value === "object"
			? Object.getPrototypeOf(value)
			: undefined;
	if (proto === Object.prototype || proto === null) {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value as object))
			out[k] =
				(SECRET_FIELD.test(k) || also?.test(k)) && v !== undefined
					? REDACTED
					: inside(v);
		return out;
	}
	return value;
}
