// What a failed sign-in step means to the person, from better-auth's error
// shape ({ status, code?, message? }). Copy lives in the message catalog under
// mobile.signIn.error.<reason>.

export type AuthFailure =
	| "invalidCredentials"
	| "invalidCode"
	| "emailNotVerified"
	| "rateLimited"
	| "tries"
	| "triesNewDevice"
	| "protectionRefused"
	| "notMoved"
	| "serverTooOld"
	| "network"
	| "unknown";

interface AuthErrorShape {
	status?: number;
	code?: string;
	message?: string;
}

/**
 * Whether an API v1 error means this phone's session is over: 401 (no valid
 * token) or 403 (the account or the token is no longer allowed in).
 */
export function isSessionEnded(error: unknown): boolean {
	const status = (error as { status?: number } | null)?.status;
	return status === 401 || status === 403;
}

/**
 * A 5xx: the server failed, or a proxy in front of one that is away said so.
 * It is a status, so nothing that rests on "no answer" may take it for one.
 */
export function isServerFault(error: unknown): boolean {
	return ((error as { status?: number } | null)?.status ?? 0) >= 500;
}

export function authFailureOf(error: AuthErrorShape | null | undefined) {
	const code = (error?.code ?? "").toUpperCase();
	// The limits per account last an hour or a day, not a minute.
	if (code === "SIGN_IN_TRIES") return "tries" as const;
	if (code === "SIGN_IN_TRIES_NEW_DEVICE") return "triesNewDevice" as const;
	if (error?.status === 429) return "rateLimited" as const;
	if (code.includes("EMAIL_NOT_VERIFIED")) return "emailNotVerified" as const;
	if (code.includes("INVALID_CODE") || code.includes("INVALID_TWO_FACTOR")) {
		return "invalidCode" as const;
	}
	if (
		code.includes("INVALID_EMAIL_OR_PASSWORD") ||
		code.includes("INVALID_PASSWORD") ||
		code.includes("USER_NOT_FOUND")
	) {
		return "invalidCredentials" as const;
	}
	if (error?.status === 401) return "invalidCredentials" as const;
	return "unknown" as const;
}

/**
 * Why the account was not deleted, from the call's status and code only: the
 * server's text is never shown. `notKnown`: no answer, a 5xx, or one that an
 * earlier try which went through would also get. The account may be gone.
 */
export type DeleteFailure =
	| "onlyAdmin"
	| "rateLimited"
	| "notKnown"
	| "unknown";

export function deleteFailureOf(error: unknown): DeleteFailure {
	const { status, code } = (error ?? {}) as {
		status?: unknown;
		code?: unknown;
	};
	if (typeof status !== "number" || status >= 500) return "notKnown";
	if ([401, 404, 409].includes(status)) return "notKnown";
	if (status === 429) return "rateLimited";
	// The last admin is refused as forbidden; the in-app session has the scope.
	if (status === 403 && code === "forbidden") return "onlyAdmin";
	return "unknown";
}
