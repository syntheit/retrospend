// Sign-in against the server's better-auth routes (/api/auth/*) through
// @better-auth/expo. The Expo client sends the app's origin, so the server
// stamps the session as the mobile app's (scoped; admin holds only for admins) and hands the
// session token back in `set-auth-token`. That token is the bearer for API
// v1; the Expo client keeps its own cookie only for the 2FA step, which the
// server ties to a cookie set by the password step.

import { expoClient } from "@better-auth/expo/client";
import { TWO_FACTOR_CODE_LENGTH } from "@retrospend/api-contract";
import type { PasswordUnlock } from "@retrospend/crypto/client";
import { createAuthClient } from "better-auth/client";
import { twoFactorClient } from "better-auth/client/plugins";
import { serverKey } from "@/lib/origin-key";
import { secureStore } from "@/lib/secure-store";
import { type AuthFailure, authFailureOf } from "./errors";
import { preloginLookup } from "./prelogin-lookup";
import { resolveSignInSecret } from "./sign-in-secret";
import type { TokenStore } from "./token-store";

export type SignInStep =
	| { status: "signedIn" }
	| { status: "twoFactor" }
	| { status: "error"; reason: AuthFailure };

export interface AuthApi {
	signIn(email: string, password: string): Promise<SignInStep>;
	/** The 6-digit authenticator code, or a backup code. */
	verifyCode(code: string): Promise<SignInStep>;
	/**
	 * What the password of the sign-in that just finished opens, once, for the
	 * caller to use and wipe; null for an account without keys.
	 */
	takeUnlock(): PasswordUnlock | null;
	signOut(): Promise<void>;
	/** Forget the Expo client's cookie and session data on this phone. */
	clearLocal(): Promise<void>;
}

/** How a typed password becomes the text the server checks (injected in tests). */
export type SecretResolver = typeof resolveSignInSecret;

export function createAuthApi(
	baseUrl: string,
	tokens: TokenStore,
	resolveSecret: SecretResolver = resolveSignInSecret,
): AuthApi {
	// The cookie and session data are stored under this prefix, per server.
	const storagePrefix = `retrospend_${serverKey(baseUrl)}`;
	const client = createAuthClient({
		baseURL: baseUrl,
		plugins: [
			expoClient({
				scheme: "retrospend",
				storagePrefix,
				storage: secureStore,
			}),
			twoFactorClient(),
		],
		fetchOptions: {
			auth: { type: "Bearer", token: () => tokens.get().then((t) => t ?? "") },
			onSuccess: async (context) => {
				const token = context.response.headers.get("set-auth-token");
				if (token) await tokens.set(token);
			},
		},
	});

	// Held from the password step until the sign-in is done, which with
	// two-factor is a second step later. Never past the next attempt.
	let pending: PasswordUnlock | null = null;
	const dropPending = () => {
		pending?.wipe();
		pending = null;
	};

	async function step(
		run: () => Promise<{
			data: unknown;
			error: { status?: number; code?: string } | null;
		}>,
	): Promise<SignInStep> {
		try {
			const { data, error } = await run();
			if (error) return { status: "error", reason: authFailureOf(error) };
			if ((data as { twoFactorRedirect?: boolean } | null)?.twoFactorRedirect) {
				return { status: "twoFactor" };
			}
			return (await tokens.get())
				? { status: "signedIn" }
				: { status: "error", reason: "unknown" };
		} catch {
			return { status: "error", reason: "network" };
		}
	}

	return {
		signIn: async (email, password) => {
			dropPending();
			// Prelogin and Argon2id first when the account has protection keys.
			const result = await resolveSecret({
				baseUrl,
				email,
				password,
				lookup: preloginLookup(baseUrl, email),
				keep: (unlock) => {
					pending = unlock;
				},
			});
			if (!result.ok) return { status: "error", reason: result.reason };
			const done = await step(() =>
				client.signIn.email({ email, password: result.secret }),
			);
			if (done.status === "error") dropPending();
			return done;
		},
		verifyCode: (code) => {
			const clean = code.replace(/\s/g, "");
			// A backup code is longer than the digits an authenticator shows.
			return step(() =>
				clean.length > TWO_FACTOR_CODE_LENGTH
					? client.twoFactor.verifyBackupCode({ code: clean })
					: client.twoFactor.verifyTotp({ code: clean }),
			);
		},
		takeUnlock() {
			const unlock = pending;
			pending = null;
			return unlock;
		},
		async signOut() {
			try {
				await client.signOut();
			} catch {
				// Offline sign out still forgets the token on this phone.
			}
		},
		async clearLocal() {
			dropPending();
			// The same "empty" value the Expo client writes itself on sign out.
			await secureStore.setItemAsync(`${storagePrefix}_cookie`, "{}");
			await secureStore.setItemAsync(`${storagePrefix}_session_data`, "{}");
		},
	};
}
