// What a prompt of a signed-in phone proves the password with. The address may
// have changed since the app read the profile (the email change ends on the
// web and signs nobody out), and prelogin answers made-up values for an address
// that is no longer the account's: the right password would then be a wrong
// one. So every prompt asks who it is right before it asks prelogin.
import type { RetrospendClient } from "@retrospend/api-client";
import { KeyFlowError } from "@retrospend/crypto/client";
import { accountScope, isAbout } from "@/data/scope";
import { protectionState } from "@/protection/state";
import type { SignedIn } from "./device-records";
import { preloginLookup } from "./prelogin-lookup";
import {
	isKeyedAccount,
	keysLookup,
	resolveSignInSecret,
	type SecretFailure,
	type SecretResult,
	secretFailureOf,
	statusOf,
	withTimeout,
} from "./sign-in-secret";

/** GET /me, unread: what a server answers is checked here. */
export type AskMe = (options: { signal: AbortSignal }) => Promise<unknown>;

/**
 * The signed-in account's address now. Throws KeyFlowError and nothing may be
 * sent: no answer, or one about someone else. Whether protection is on comes
 * with it, and is learned like any other time (ON stays).
 */
export async function signedInEmail(
	{ baseUrl, userId }: SignedIn,
	askMe: AskMe,
): Promise<string> {
	let answer: unknown;
	try {
		answer = await withTimeout(askMe);
	} catch (error) {
		throw new KeyFlowError(
			statusOf(error) === 429 ? "rateLimited" : "unavailable",
		);
	}
	const scope = accountScope(baseUrl, userId);
	const me = (answer ?? {}) as {
		email?: unknown;
		protection?: unknown;
	};
	if (
		!isAbout(answer, scope) ||
		typeof me.email !== "string" ||
		me.email === ""
	)
		throw new KeyFlowError("downgrade");
	await protectionState.learn(scope, me);
	return me.email;
}

type Prompt = SignedIn & { api: RetrospendClient };

/** Whether a password change has to rotate keys (isKeyedAccount), or why that cannot be told and nothing may be sent. */
export async function sessionIsKeyed(
	input: Prompt,
): Promise<
	{ ok: true; keyed: boolean } | { ok: false; reason: SecretFailure }
> {
	const { api } = input;
	try {
		// First: it also says whether the account is protected.
		await signedInEmail(input, (o) => api.platform.me(undefined, o));
		const keyed = await isKeyedAccount({ ...input, lookup: keysLookup(api) });
		return { ok: true, keyed };
	} catch (error) {
		return { ok: false, reason: secretFailureOf(error) };
	}
}

/** The current password of the signed-in account as what the server checks, or why nothing may be sent. */
export async function resolveSessionSecret(
	input: Prompt & { password: string },
): Promise<SecretResult> {
	const { api, baseUrl, userId, password } = input;
	try {
		const email = await signedInEmail(input, (o) =>
			api.platform.me(undefined, o),
		);
		return await resolveSignInSecret({
			baseUrl,
			userId,
			email,
			password,
			prelogin: preloginLookup(baseUrl, email),
		});
	} catch (error) {
		return { ok: false, reason: secretFailureOf(error) };
	}
}
