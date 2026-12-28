// Proving the password of an account that has no key set any more. Protection
// was turned off on another phone and the password reset since, which deletes
// the keys: there is nothing left to open with it, so it is proved by signing
// in again. Only the value derived from it is ever sent (session-secret.ts).
import type { RetrospendClient } from "@retrospend/api-client";
import type { SignedIn } from "./device-records";
import { type SignInAgain, signInStepOf } from "./enable";
import { resolveSessionSecret, signedInEmail } from "./session-secret";
import {
	type SecretFailure,
	secretFailureOf,
	withDerivedSecret,
	withTimeout,
} from "./sign-in-secret";

export type ProofFailure = SecretFailure | "wrongPassword" | "triesSpent";

/** The derived value once the server took it, or why there is none. */
export async function provePassword(
	input: SignedIn & {
		api: RetrospendClient;
		password: string;
		session: Pick<SignInAgain, "signIn"> & { dropCode(): Promise<void> };
	},
): Promise<{ ok: true; secret: string } | { ok: false; reason: ProofFailure }> {
	const { api, session } = input;
	const derived = await resolveSessionSecret(input);
	if (!derived.ok) return derived;
	const { secret } = derived;
	try {
		const email = await signedInEmail(input, (o) =>
			api.platform.me(undefined, o),
		);
		const step = signInStepOf(
			await withTimeout(() =>
				withDerivedSecret(secret, () => session.signIn(email, secret)),
			),
		);
		// A code is only asked for after the right password. Nobody will type it,
		// and the session in use stays.
		if (step.status === "twoFactor")
			await session.dropCode().catch(() => undefined);
		if (step.status !== "error") return { ok: true, secret };
		if (step.kind === "rejected") return { ok: false, reason: "wrongPassword" };
		if (step.kind === "rateLimited" || step.kind === "triesSpent")
			return { ok: false, reason: step.kind };
		return {
			ok: false,
			reason: step.kind === "unreachable" ? "network" : "unknown",
		};
	} catch (error) {
		return { ok: false, reason: secretFailureOf(error) };
	}
}
