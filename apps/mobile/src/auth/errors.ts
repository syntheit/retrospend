// What a failed sign-in step means to the person, from better-auth's error
// shape ({ status, code?, message? }). Copy lives in the message catalog under
// mobile.signIn.error.<reason>.

export type AuthFailure =
	| "invalidCredentials"
	| "invalidCode"
	| "emailNotVerified"
	| "rateLimited"
	| "protectionRefused"
	| "keysMissing"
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

export function authFailureOf(error: AuthErrorShape | null | undefined) {
	const code = (error?.code ?? "").toUpperCase();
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

/** Why deleting the account was refused, from the call's status and code only: the server's text is never shown. */
export type DeleteFailure =
	| "onlyAdmin"
	| "rateLimited"
	| "network"
	| "wrongPassword"
	| "unknown";

export function deleteFailureOf(error: unknown): DeleteFailure {
	const { status, code } = (error ?? {}) as {
		status?: unknown;
		code?: unknown;
	};
	if (typeof status !== "number") return "network";
	if (status === 429) return "rateLimited";
	// The last admin is refused as forbidden; the in-app session has the scope.
	if (status === 403 && code === "forbidden") return "onlyAdmin";
	if (status === 400) return "wrongPassword";
	return "unknown";
}

/**
 * Whether the answer proves the account is still there. No answer, a 5xx and an
 * ended session (an earlier try may have done it) do not.
 */
export function notDeleted(error: unknown): boolean {
	const { status } = (error ?? {}) as { status?: unknown };
	return (
		typeof status === "number" &&
		status >= 400 &&
		status < 500 &&
		status !== 401 &&
		status !== 404 &&
		status !== 409
	);
}
