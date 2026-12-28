// Sign-in against the server's better-auth routes (/api/auth/*) through
// @better-auth/expo. The Expo client sends the app's origin, so the server
// stamps the session as the mobile app's (scoped; admin holds only for admins) and hands the
// session token back in `set-auth-token`. That token is the bearer for API
// v1; the Expo client keeps its own cookie only for the 2FA step, which the
// server ties to a cookie set by the password step.

import { expoClient } from "@better-auth/expo/client";
import { TWO_FACTOR_CODE_LENGTH } from "@retrospend/api-contract";
import type { PasswordUnlock } from "@retrospend/crypto/client";
import { appAgent } from "@retrospend/domain/app-agent";
import { createAuthClient } from "better-auth/client";
import { twoFactorClient } from "better-auth/client/plugins";
import Constants from "expo-constants";
import * as Device from "expo-device";
import { Platform } from "react-native";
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
	 * caller to use and wipe.
	 */
	takeUnlock(): PasswordUnlock | null;
	signOut(): Promise<void>;
	/** Ends the session of a token this phone does not use any more. Rejects when the server did not say so. */
	endSession(token: string): Promise<void>;
	/** Forget the Expo client's cookie and session data on this phone. */
	clearLocal(): Promise<void>;
}

/**
 * An answer's JSON without `redirect` and `url`. better-auth's plugins open the
 * page those two name (they are for social sign-in, which the app does not
 * have), so a server could put its own page, with a password field, in front of
 * someone who just typed one. This runs before any plugin sees the answer.
 */
export function parseAnswer(text: string): unknown {
	let answer: unknown;
	try {
		// A key named __proto__ would become the prototype of a copy, and with it
		// the two fields taken out below.
		answer = JSON.parse(text, (key, value) =>
			key === "__proto__" ? undefined : value,
		);
	} catch {
		return null;
	}
	if (typeof answer === "object" && answer !== null) {
		const fields = answer as Record<string, unknown>;
		delete fields.redirect;
		delete fields.url;
	}
	return answer;
}

/** How a typed password becomes the text the server checks (injected in tests). */
export type SecretResolver = typeof resolveSignInSecret;

/** The app's own, by which the server knows a request of the phone. */
const SCHEME = "retrospend";

const thisPhone = () =>
	appAgent({
		version: Constants.expoConfig?.version,
		model: Device.modelName ?? undefined,
		system: `${Platform.OS === "ios" ? "iOS" : "Android"} ${Platform.Version}`,
	});

export function createAuthApi(
	baseUrl: string,
	tokens: TokenStore,
	resolveSecret: SecretResolver = resolveSignInSecret,
): AuthApi {
	// The cookie and session data are stored under this prefix, per server.
	const storagePrefix = `retrospend_${serverKey(baseUrl)}`;
	/** A step of a sign-in is under way: only its answer may bring a token. */
	let signing = false;
	const client = createAuthClient({
		baseURL: baseUrl,
		plugins: [
			expoClient({
				scheme: SCHEME,
				storagePrefix,
				storage: secureStore,
			}),
			twoFactorClient(),
		],
		fetchOptions: {
			jsonParser: parseAnswer,
			// What the list of signed-in devices calls this phone.
			headers: { "user-agent": thisPhone() },
			auth: { type: "Bearer", token: () => tokens.get().then((t) => t ?? "") },
			onSuccess: async (context) => {
				// The answer to a sign-out brings none, whatever the server puts in it.
				if (!signing) return;
				const token = context.response.headers.get("set-auth-token");
				if (token) await tokens.set(token);
			},
		},
	});

	// Held from the password step until the sign-in is done, which with
	// two-factor is a second step later. Never past the next attempt.
	let pending: PasswordUnlock | null = null;
	// Writes this phone's records of the account, once the sign-in stands.
	let accepted: ((userId?: string) => Promise<void>) | null = null;
	// Whose account the last answer says it is.
	let answeredId: string | undefined;
	const dropPending = () => {
		pending?.wipe();
		pending = null;
		accepted = null;
	};

	async function step(
		run: () => Promise<{
			data: unknown;
			error: { status?: number; code?: string } | null;
		}>,
	): Promise<SignInStep> {
		signing = true;
		try {
			const { data, error } = await run();
			const id = (data as { user?: { id?: unknown } } | null)?.user?.id;
			answeredId = typeof id === "string" ? id : undefined;
			if (error) return { status: "error", reason: authFailureOf(error) };
			if ((data as { twoFactorRedirect?: boolean } | null)?.twoFactorRedirect) {
				return { status: "twoFactor" };
			}
			return (await tokens.get())
				? { status: "signedIn" }
				: { status: "error", reason: "unknown" };
		} catch {
			return { status: "error", reason: "network" };
		} finally {
			signing = false;
		}
	}

	/**
	 * The end of a sign-in, with or without a code. A phone that cannot write
	 * that it saw this account would trust a lying server the next time, so the
	 * sign-in does not stand.
	 */
	async function finish(done: SignInStep): Promise<SignInStep> {
		if (done.status !== "signedIn") return done;
		try {
			await accepted?.(answeredId);
			accepted = null;
			return done;
		} catch {
			dropPending();
			await signOut();
			await tokens.clear();
			return { status: "error", reason: "unknown" };
		}
	}

	async function signOut() {
		try {
			await client.signOut();
		} catch {
			// Offline sign out still forgets the token on this phone.
		}
	}

	return {
		signIn: async (email, password) => {
			dropPending();
			if (password === "")
				return { status: "error", reason: "invalidCredentials" };
			// Prelogin and Argon2id first: only what they give is ever sent.
			const result = await resolveSecret({
				baseUrl,
				email,
				password,
				prelogin: preloginLookup(baseUrl, email),
				keep: (unlock) => {
					pending = unlock;
				},
			});
			if (!result.ok) return { status: "error", reason: result.reason };
			accepted = result.accepted;
			const done = await step(() =>
				client.signIn.email({ email, password: result.secret }),
			);
			if (done.status === "error") dropPending();
			return finish(done);
		},
		verifyCode: async (code) => {
			const clean = code.replace(/\s/g, "");
			// A backup code is longer than the digits an authenticator shows.
			return finish(
				await step(() =>
					clean.length > TWO_FACTOR_CODE_LENGTH
						? client.twoFactor.verifyBackupCode({ code: clean })
						: client.twoFactor.verifyTotp({ code: clean }),
				),
			);
		},
		takeUnlock() {
			const unlock = pending;
			pending = null;
			return unlock;
		},
		signOut,
		async endSession(token) {
			// Not through the client, which would forget the cookie of the session in use.
			const answer = await fetch(`${baseUrl}/api/auth/sign-out`, {
				method: "POST",
				credentials: "omit",
				headers: {
					authorization: `Bearer ${token}`,
					"content-type": "application/json",
					"expo-origin": `${SCHEME}://`,
				},
				body: "{}",
			});
			// 401: it is gone already.
			if (!answer.ok && answer.status !== 401)
				throw new Error(`The session was not ended: ${answer.status}`);
		},
		async clearLocal() {
			dropPending();
			// The same "empty" value the Expo client writes itself on sign out.
			await secureStore.setItemAsync(`${storagePrefix}_cookie`, "{}");
			await secureStore.setItemAsync(`${storagePrefix}_session_data`, "{}");
		},
	};
}
