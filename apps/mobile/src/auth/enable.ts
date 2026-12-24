// Turning on Advanced protection, the phone's side: the sheet's two callbacks
// (makeKeys, save) over this phone's ports. The flow (make the keys, check
// them before sending, send, read them back with the digest, word every
// failure) is @retrospend/crypto/client's, shared with the web; this file
// only calls the typed API client, signs in again when the session is too
// old, and keeps the keystore record. It throws KeyFlowError and nothing else.
import type { RetrospendClient } from "@retrospend/api-client";
import {
	type AdoptKeys,
	createEnableCallbacks,
	type EnableCallbacks,
	type EnablePorts,
	type EnableSignInStep,
} from "@retrospend/crypto/client";
import { newClientId } from "@/data/ids";
import type { SignInStep } from "./auth-api";
import { paintFrames } from "./paint";
import {
	callWithTimeout,
	type KdfLookup,
	keysRecord,
	lookupPort,
	openPort,
	type SecretDeps,
	withTimeout,
} from "./sign-in-secret";
import { withTyped } from "./typed-text-for-now";

/** Sign-in as the session holds it: the password step, then the code when the account has two-factor. */
export interface SignInAgain {
	signIn(email: string, password: string): Promise<SignInStep>;
	verifyCode(code: string): Promise<SignInStep>;
}

export type PhoneEnableInput = {
	api: Pick<RetrospendClient["protection"], "enable" | "openKeys">;
	baseUrl: string;
	email: string;
	/** The account id: the wraps are bound to it. */
	userId: string;
	/** Prelogin for this email: how the account signs in now. */
	prelogin: KdfLookup;
	/** Read when it is needed, so a session that changed since the sheet opened is the one used. */
	session: () => SignInAgain;
	/** A fresh Idempotency-Key for each draft. */
	newKey?: () => string;
	/** The phone's key holder: it gets the keys once the server read them back. */
	adopt?: AdoptKeys;
};

export type PhoneEnableDeps = Pick<SecretDeps, "primitives" | "store"> & {
	/** Lets the busy state paint before Argon2id blocks the JS thread. */
	paint?: () => Promise<void>;
};

/** The session's sign-in answer as a step: invalid credentials and an invalid code are the server saying no to what was typed. */
export function signInStepOf(step: SignInStep): EnableSignInStep {
	if (step.status !== "error") return step;
	switch (step.reason) {
		case "invalidCredentials":
		case "invalidCode":
			return { status: "error", kind: "rejected" };
		case "rateLimited":
			return { status: "error", kind: "rateLimited" };
		case "network":
			return { status: "error", kind: "unreachable" };
		default:
			return { status: "error", kind: "other" };
	}
}

/** A sign-in step with a time limit: no answer is "could not reach the server", like a lost connection. */
async function timedStep(
	run: () => Promise<SignInStep>,
): Promise<EnableSignInStep> {
	try {
		return signInStepOf(await withTimeout(() => run()));
	} catch {
		return { status: "error", kind: "unreachable" };
	}
}

function ports(
	input: PhoneEnableInput,
	deps: PhoneEnableDeps,
	typed: () => string,
): EnablePorts {
	return {
		primitives: deps.primitives,
		paint: deps.paint ?? paintFrames,
		prelogin: lookupPort({
			...input.prelogin,
			ask: () => withTimeout(() => input.prelogin.ask()),
		}),
		records: {
			// Enable only reads this to refuse `old`, which it refuses anyway.
			seen: { has: async () => false, set: async () => undefined },
			keys: keysRecord(input, deps),
		},
		userId: input.userId,
		newKey: input.newKey ?? newClientId,
		enable: async (body, idempotencyKey) => {
			await callWithTimeout((o) =>
				input.api.enable(body, { ...o, context: { idempotencyKey } }),
			);
		},
		...openPort(input.api),
		adopt: input.adopt,
		// The session derives by itself, so it gets what was typed for now.
		signIn: () => timedStep(() => input.session().signIn(input.email, typed())),
		verifyCode: (code) => timedStep(() => input.session().verifyCode(code)),
	};
}

/**
 * The enable sheet's callbacks for the signed-in account. One instance per
 * sheet: its drafts are remembered here, so `save` only takes a draft this
 * instance's `makeKeys` made. `params` is for tests (cheaper Argon2id).
 */
export function phoneEnableCallbacks(
	input: PhoneEnableInput,
	deps: PhoneEnableDeps,
	params?: { memoryKiB: number; passes: number },
): EnableCallbacks {
	return withTyped((typed) =>
		createEnableCallbacks(
			ports(input, deps, typed),
			params ? { params } : undefined,
		),
	);
}
