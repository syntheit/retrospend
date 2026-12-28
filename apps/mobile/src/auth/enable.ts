// Turning on Advanced protection, the phone's side: the sheet's two callbacks
// (makeKeys, save) over this phone's ports. The flow (make the keys, prove the
// current password, check them before sending, send, read them back with the digest, word every
// failure) is @retrospend/crypto/client's; this file
// only calls the typed API client, asks what is in the way, signs in through the
// session, and keeps the keystore record. It throws EnableFailure and nothing else.
import type { RetrospendClient } from "@retrospend/api-client";
import { protectedPasswordMeetsRules } from "@retrospend/api-contract";
import {
	type AdoptKeys,
	createEnableCallbacks,
	type EnableCallbacks,
	EnableFailure,
	type EnablePorts,
	type EnableSignInStep,
	KeyFlowError,
	type MadeSet,
} from "@retrospend/crypto/client";
import { REFUSALS, type Reason } from "@retrospend/device-account/turn";
import { newClientId } from "@/data/ids";
import type { SignInStep } from "./auth-api";
import { deviceRecords, mayBeProtected } from "./device-records";
import { paintFrames } from "./paint";
import { type AskMe, signedInEmail } from "./session-secret";
import {
	callWithTimeout,
	lookupPort,
	openPort,
	type SecretDeps,
	withDerivedSecret,
	withTimeout,
} from "./sign-in-secret";

/** Sign-in as the session holds it: the password step, then the code when the account has two-factor. */
export interface SignInAgain {
	signIn(email: string, password: string): Promise<SignInStep>;
	verifyCode(code: string): Promise<SignInStep>;
}

export type PhoneEnableInput = {
	api: Pick<RetrospendClient["protection"], "enable" | "openKeys" | "state">;
	baseUrl: string;
	email: string;
	/** The account id: the wraps are bound to it. */
	userId: string;
	/** GET /me: the address may have changed since `email` was read. */
	me: AskMe;
	/** Prelogin: how this address signs in now. */
	prelogin: (email: string) => Promise<unknown>;
	/** Read when it is needed, so a session that changed since the sheet opened is the one used. */
	session: () => SignInAgain;
	/** A fresh Idempotency-Key for each draft. */
	newKey?: () => string;
	/** The account has keys this phone did not make (useProtectionStatus): new ones take their place. */
	replaces: () => boolean;
	/** Keeps the record that this phone made the set (protection/made-keys.ts). */
	remember: (made: MadeSet) => Promise<void>;
	/** The phone's key holder: it gets the keys once the server read them back. */
	adopt?: AdoptKeys;
	/** The same holder: the new password's sign-in secret, for the turn-on that follows. */
	proved?: (authKey: string) => void;
	/** Writes only this phone has. */
	unsent: () => Promise<number>;
};

export type PhoneEnableDeps = SecretDeps & {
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
		// These last an hour, not a minute.
		case "tries":
		case "triesNewDevice":
			return { status: "error", kind: "triesSpent" };
		case "network":
			return { status: "error", kind: "unreachable" };
		default:
			return { status: "error", kind: "other" };
	}
}

/**
 * What would refuse the turn-on now, as the screens name it; null when nothing
 * would, or a server from before it could say. Asked before the password changes:
 * what this phone has not sent, then what the server knows. Rejects without an answer.
 */
export async function whatIsInTheWay(
	input: Pick<PhoneEnableInput, "unsent"> & {
		api: Pick<PhoneEnableInput["api"], "state">;
	},
): Promise<Reason | null> {
	if ((await input.unsent()) > 0) return "unsent_changes";
	const { blockedBy } = await callWithTimeout((o) =>
		input.api.state(undefined, o),
	);
	const first = blockedBy?.[0];
	return first ? REFUSALS[first] : null;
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

function ports(input: PhoneEnableInput, deps: PhoneEnableDeps): EnablePorts {
	// The address the proof was derived for, for a sign-in with the same secret.
	let address = input.email;
	return {
		primitives: deps.primitives,
		paint: deps.paint ?? paintFrames,
		prelogin: async () => {
			address = await signedInEmail(input, input.me);
			// A second key set would replace the one that opens the data.
			if (await mayBeProtected(input, deps))
				throw new KeyFlowError("downgrade");
			return lookupPort(() => withTimeout(() => input.prelogin(address)))();
		},
		records: deviceRecords(input, deps),
		userId: input.userId,
		newKey: input.newKey ?? newClientId,
		enable: async (body, idempotencyKey) => {
			await callWithTimeout((o) =>
				input.api.enable(body, { ...o, context: { idempotencyKey } }),
			);
		},
		...openPort(input.api),
		replaces: input.replaces,
		remember: input.remember,
		adopt: input.adopt,
		proved: input.proved,
		inTheWay: () => whatIsInTheWay(input),
		signIn: (secret) =>
			timedStep(() =>
				withDerivedSecret(secret, () =>
					input.session().signIn(address, secret),
				),
			),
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
	const callbacks = createEnableCallbacks(
		ports(input, deps),
		params ? { params } : undefined,
	);
	return {
		makeKeys: callbacks.makeKeys,
		save: async (draft, typed) => {
			// The server never sees this password: the rule holds here.
			if (!protectedPasswordMeetsRules(typed.next))
				throw new EnableFailure("failed");
			return callbacks.save(draft, typed);
		},
	};
}
