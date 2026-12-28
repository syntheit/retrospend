// What the web does with a typed password, for every form and sheet that asks
// for one: sign in, prove the password inside the app, set a new one. What
// leaves is a derived secret or a credential text (@retrospend/crypto); only an
// account that has not moved sends typed text, and only from old-account.ts.
import { passwordMeetsRules } from "@retrospend/api-contract";
import type { EnableSignInStep, SignInAnswer } from "@retrospend/crypto/client";
import { normalizeEmail } from "./device-records";
import {
	moveAfterSignIn,
	moveOldAccount,
	type OldAccountDeps,
	signInOldAccount,
} from "./old-account";
import {
	defaults,
	flowPorts,
	type SessionAccount,
	SignInSecretError,
	signedInEmail,
	signInSecretFor,
	withCore,
} from "./sign-in-secret";

/** better-auth's answer to a sign-in. */
export type AuthResult = {
	data: unknown;
	error: { status?: number; message?: string; code?: string } | null;
};

/** It as a sign-in step: 400 and 401 are the server saying no to what was typed. */
export function signInStepOf(result: AuthResult): EnableSignInStep {
	const status = result.error?.status;
	if (result.error) {
		return {
			status: "error",
			kind:
				status === undefined
					? "unreachable"
					: status === 429
						? "rateLimited"
						: status === 400 || status === 401
							? "rejected"
							: "other",
		};
	}
	return (result.data as { twoFactorRedirect?: boolean } | null)
		?.twoFactorRedirect
		? { status: "twoFactor" }
		: { status: "signedIn" };
}

export type PasswordDeps = OldAccountDeps & {
	/** Sends a derived secret; better-auth's client by default. */
	signIn?: (email: string, secret: string) => Promise<AuthResult>;
};

const sendSecret = async (email: string, secret: string) => {
	const { authClient } = await import("~/lib/auth-client");
	return authClient.signIn.email({ email, password: secret });
};

export type SignInAttempt = {
	result: AuthResult;
	/**
	 * Set when a two-factor code is still to come: call it once the code was
	 * accepted. It is what a finished sign-in does (null when that is done, or
	 * when the sign-in failed), and it never fails one.
	 */
	afterCode: (() => Promise<void>) | null;
};

/**
 * Signs in with a typed password. Once the sign-in stands, an account that has
 * not moved is moved. Throws SignInSecretError when it cannot tell what to send.
 */
export async function signInWithPassword(
	typedEmail: string,
	password: string,
	deps: PasswordDeps = {},
): Promise<SignInAttempt> {
	const email = normalizeEmail(typedEmail);
	const ask = () => signInSecretFor(email, password, { deps });
	const send = async (answer: SignInAnswer) =>
		answer.form === "old"
			? ([
					await signInOldAccount(email, password, deps),
					() => moveAfterSignIn(email, password, deps),
				] as const)
			: ([
					await (deps.signIn ?? sendSecret)(email, answer.secret),
					answer.accepted,
				] as const);
	const answer = await ask();
	let [result, finish] = await send(answer);
	if (answer.form === "old" && result.error?.status === 401) {
		// Another tab may have moved the account since prelogin answered.
		const now = await ask().catch(() => answer);
		if (now.form === "secret") [result, finish] = await send(now);
	}
	const { status } = signInStepOf(result);
	if (status === "signedIn") await finish();
	return { result, afterCode: status === "twoFactor" ? finish : null };
}

/**
 * The current password for a prompt inside the app, always as the derived
 * secret: an account that has not moved is moved first. Throws
 * SignInSecretError (`wrongPassword` only from that move).
 */
export async function sessionSecret(
	account: SessionAccount,
	password: string,
	deps: OldAccountDeps = {},
): Promise<string> {
	const email = await withCore((core) =>
		signedInEmail(core, { ...defaults(), ...deps }, account),
	);
	const answer = await signInSecretFor(email, password, { deps });
	if (answer.form === "secret") return answer.secret;
	const moved = await moveOldAccount(email, password, deps);
	if (moved !== null) return moved;
	// Another tab was faster: its salt is the one that counts.
	const now = await signInSecretFor(email, password, { deps });
	if (now.form === "secret") return now.secret;
	throw new SignInSecretError("unavailable");
}

/**
 * A new password for an account without keys, as the text the server stores it
 * from. The server never sees the password, so this is where the rules hold.
 * Throws SignInSecretError.
 */
export function newPasswordText(
	password: string,
	deps: OldAccountDeps = {},
): Promise<string> {
	return withCore(async (core) => {
		if (!passwordMeetsRules(password))
			throw new SignInSecretError("weakPassword");
		const ports = flowPorts(core, { ...defaults(), ...deps }, "");
		return (await core.makeCredential(ports, password)).text;
	});
}
