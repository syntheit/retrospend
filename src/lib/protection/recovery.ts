// Recovering an account with the recovery key, the web's side: the reset link
// check and the recovery callbacks' ports (begin, check, commit) over this
// browser's fetch. The flow (prove the key before a new password is asked for,
// make and check the new wraps, settle a lost commit by the link check, word
// every failure) is @retrospend/crypto/client's, shared with the phone; this
// file only asks the server and holds the reset token. It throws KeyFlowError
// and nothing else.
import { protectedPasswordMeetsRules } from "@retrospend/api-contract";
import type {
	RecoveryCallbacks,
	RecoveryFlowPorts,
	RecoveryLink,
} from "@retrospend/crypto/client";
import {
	type Core,
	defaults,
	loadCore,
	post,
	refusal,
	type SignInSecretDeps,
	webPrimitives,
} from "./sign-in-secret";

const CHECK = "/api/v1/auth/recovery/check";
const BEGIN = "/api/v1/auth/recovery/begin";
const COMMIT = "/api/v1/auth/recovery";

/**
 * Asks what the link leads to. `invalid` is the recovery check not knowing
 * the link (unknown, spent, expired or made by an admin: one answer for all),
 * which is not the same as the plain reset refusing it: the page shows the
 * plain reset form for it and the server judges the token at submit. Throws KeyFlowError
 * (`unavailable`, `rateLimited`) when the question could not be answered, and
 * for an answer of another shape: the page then offers Retry, and never shows
 * the plain reset form on a guess.
 */
export async function checkRecoveryLink(
	token: string,
	options: { deps?: Partial<SignInSecretDeps> } = {},
): Promise<RecoveryLink | "invalid"> {
	const deps = { ...defaults(), ...options.deps };
	const core = await loadCore();
	const wire = await post(core, deps, CHECK, { token });
	if (wire.status === 404) return "invalid";
	if (wire.status !== 200) throw refusal(core, wire);
	return core.readRecoveryLink(wire.body);
}

function ports(
	core: Core,
	deps: SignInSecretDeps,
	token: string,
): RecoveryFlowPorts {
	const answer = async (path: string, body: Record<string, unknown>) => {
		const wire = await post(core, deps, path, { token, ...body });
		if (wire.status !== 200) throw refusal(core, wire);
		return wire.body;
	};
	return {
		primitives: deps.primitives ?? webPrimitives,
		paint: deps.paint,
		begin: (body) => answer(BEGIN, body),
		check: async () => {
			await answer(CHECK, {});
		},
		commit: async (body) => {
			await answer(COMMIT, body);
		},
	};
}

export type WebRecoveryOptions = {
	deps?: Partial<SignInSecretDeps>;
	/** Tests only: cheaper Argon2id parameters than the real ones. */
	params?: { memoryKiB: number; passes: number };
};

/**
 * The recovery sheet's callbacks for one reset link. One instance per sheet:
 * its handles are remembered here, so `finish` only takes a handle this
 * instance's `begin` made.
 */
export function webRecoveryCallbacks(
	token: string,
	options: WebRecoveryOptions = {},
): RecoveryCallbacks {
	const deps: SignInSecretDeps = { ...defaults(), ...options.deps };
	let built: Promise<RecoveryCallbacks> | null = null;
	const callbacks = () => {
		built ??= loadCore()
			.then((core) =>
				core.createRecoveryCallbacks(
					ports(core, deps, token),
					options.params ? { params: options.params } : undefined,
				),
			)
			.catch((error: unknown) => {
				// A script that failed to load is tried again, not remembered.
				built = null;
				throw error;
			});
		return built;
	};
	return {
		begin: (keyText) => callbacks().then((c) => c.begin(keyText)),
		finish: async (handle, input) => {
			const c = await callbacks();
			// The server never sees this password: the rule holds here.
			if (!protectedPasswordMeetsRules(input.password))
				throw new (await loadCore()).KeyFlowError("failed");
			return c.finish(handle, input);
		},
	};
}
