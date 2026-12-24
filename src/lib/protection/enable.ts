// Turning on Advanced protection, the web's side: the sheet's two callbacks
// (makeKeys, save) over this browser's ports. The flow (make the keys, check
// them before sending, send, read them back with the digest, word every
// failure) is @retrospend/crypto/client's, shared with the phone; this file
// only asks the server, signs in again when the session is too old, keeps this
// browser's records, and moves an account that still signs in with typed text
// before its keys are sent. It throws EnableFailure and nothing else.
import { protectedPasswordMeetsRules } from "@retrospend/api-contract";
import type {
	EnableCallbacks,
	EnablePorts,
	EnableSignInStep,
	FailureCode,
} from "@retrospend/crypto/client";
import { generateId } from "~/lib/id";
import { normalizeEmail } from "./device-records";
import { moveOldAccount, type OldAccountSender } from "./old-account";
import { type AuthResult, signInStepOf } from "./password";
import {
	type Core,
	defaults,
	flowPorts,
	loadCore,
	post,
	refusal,
	type SessionAccount,
	type SignInSecretDeps,
	SignInSecretError,
	signedInEmail,
} from "./sign-in-secret";

/** What signing in again needs from the auth client; the tests pass their own. */
export interface SessionRefresh {
	/** Email and sign-in secret sign-in. `twoFactor` means a code is asked next. */
	signIn(email: string, secret: string): Promise<EnableSignInStep>;
	verifyCode(code: string): Promise<EnableSignInStep>;
}

/** better-auth's own client, loaded when a session has to be renewed. */
async function authClientRefresh(): Promise<SessionRefresh> {
	const { authClient } = await import("~/lib/auth-client");
	const run = async (
		go: () => Promise<AuthResult>,
	): Promise<EnableSignInStep> => {
		try {
			return signInStepOf(await go());
		} catch {
			return { status: "error", kind: "unreachable" };
		}
	};
	return {
		signIn: (email, secret) =>
			run(() => authClient.signIn.email({ email, password: secret })),
		verifyCode: (code) => run(() => authClient.twoFactor.verifyTotp({ code })),
	};
}

export type WebEnableDeps = SignInSecretDeps & {
	session?: SessionRefresh;
	old?: OldAccountSender;
	newKey?: () => string;
};

export type WebEnableOptions = {
	deps?: Partial<WebEnableDeps>;
	/** Tests only: cheaper Argon2id parameters than the real ones. */
	params?: { memoryKiB: number; passes: number };
};

function ports(
	core: Core,
	deps: WebEnableDeps,
	account: SessionAccount,
): EnablePorts {
	const base = flowPorts(core, deps, account.email);
	const answer = async (path: string, body: unknown, key?: string) => {
		const wire = await post(core, deps, path, body, key);
		if (wire.status !== 200) throw refusal(core, wire);
		return wire.body;
	};
	let session: SessionRefresh | undefined;
	// The address the proof was derived for, for a sign-in with the same secret.
	let { email } = account;
	return {
		primitives: base.primitives,
		paint: base.paint,
		prelogin: async () => {
			email = await signedInEmail(core, deps, account);
			return flowPorts(core, deps, email).prelogin();
		},
		records: base.records,
		userId: account.id,
		newKey: deps.newKey ?? generateId,
		enable: async (body, key) => {
			await answer("/api/v1/me/protection/enable", body, key);
		},
		open: (body) => answer("/api/v1/me/protection/keys/open", body),
		signIn: async (secret) => {
			session ??= deps.session ?? (await authClientRefresh());
			return session.signIn(normalizeEmail(email), secret);
		},
		verifyCode: async (code) => {
			session ??= deps.session ?? (await authClientRefresh());
			return session.verifyCode(code);
		},
	};
}

/**
 * The enable sheet's callbacks for the signed-in account. One instance per
 * sheet: its drafts are remembered here, so `save` only takes a draft this
 * instance's `makeKeys` made.
 */
export function webEnableCallbacks(
	account: SessionAccount,
	options: WebEnableOptions = {},
): EnableCallbacks {
	const deps: WebEnableDeps = { ...defaults(), ...options.deps };
	let built: Promise<EnableCallbacks> | null = null;
	const callbacks = () => {
		built ??= loadCore()
			.then((core) =>
				core.createEnableCallbacks(
					ports(core, deps, account),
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
		makeKeys: async (password) => {
			const c = await callbacks();
			// The server never sees this password: the rule holds here.
			if (!protectedPasswordMeetsRules(password))
				throw new (await loadCore()).EnableFailure("failed");
			return c.makeKeys(password);
		},
		save: async (draft, input) => {
			const c = await callbacks();
			const core = await loadCore();
			try {
				await c.save(draft, input);
			} catch (error) {
				if (core.failureCode(error) !== "notMoved") throw error;
				try {
					await moveOldAccount(account.email, input.password, deps);
				} catch (failed) {
					throw new core.EnableFailure(moveFailure(failed));
				}
				await c.save(draft, input);
			}
		},
	};
}

/** What the sheet says when the account could not be moved first. */
function moveFailure(error: unknown): FailureCode {
	const code = error instanceof SignInSecretError ? error.code : null;
	if (code === "wrongPassword") return "wrongPassword";
	return code === "rateLimited" ? "tooMany" : "failed";
}
