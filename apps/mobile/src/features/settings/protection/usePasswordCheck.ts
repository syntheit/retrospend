import { asKeyFlowError, enableFailureFor } from "@retrospend/crypto/client";
import { useState } from "react";
import { useTranslations } from "use-intl";
import { type ProofFailure, provePassword } from "@/auth/prove-password";
import { useSession } from "@/auth/session";
import { keyHolderFor } from "@/protection/key-holder";
import { noteEnd } from "./noteStop";
import type { Direction } from "./run";

/** What the person reads when the password could not be proved. */
const WORDS = {
	wrongPassword: "wrongPassword",
	rateLimited: "tooMany",
	triesSpent: "triesSpent",
	protectionRefused: "answerRefused",
	notMoved: "notMoved",
	serverTooOld: "serverTooOld",
	network: "failed",
	unknown: "failed",
} as const satisfies Record<ProofFailure, string>;

const blank = (step: object | null) => ({
	step,
	password: "",
	busy: false,
	error: null as string | null,
	/** It failed for no reason the person can act on, so a report is offered. */
	failed: false,
});

/**
 * Opening the keys with the password checks it, and is what the run proves to
 * the server with. An account that was turned off elsewhere may have lost its
 * keys to a password reset since: to send, signing in again proves it. What is typed belongs to the one confirm step (`step`) it
 * was typed into: however that step ends, the next one starts empty.
 */
export function usePasswordCheck(
	step: { direction: Direction } | null,
	/** Turning on found that the account has no keys any more. */
	onGone?: () => void,
) {
	const t = useTranslations("protection");
	const { api, baseUrl, state, signIn, dropCode } = useSession();
	const me = state.status === "signedIn" ? state.me : null;
	const [held, setHeld] = useState(() => blank(step));
	// Dropped in the render that sees another step, not kept unseen.
	if (held.step !== step) setHeld(blank(step));
	const { password, busy, error, failed } =
		held.step === step ? held : blank(step);
	/** A check that ends after its step says nothing on the next one. */
	const update = (patch: Partial<ReturnType<typeof blank>>) =>
		setHeld((now) => (now.step === step ? { ...now, ...patch } : now));
	async function check(): Promise<boolean> {
		if (busy || !api || !baseUrl || !me) return false;
		update({ busy: true, error: null, failed: false });
		const account = { baseUrl, userId: me.id };
		const holder = keyHolderFor(account);
		const no = (words: Parameters<typeof t>[0]) => {
			const failed = words === "errors.failed";
			if (failed && step)
				noteEnd(step.direction, { ok: false, reason: "failed" }, false);
			update({ busy: false, error: t(words), failed });
			return false;
		};
		try {
			await holder.unlock(password, api.protection);
		} catch (failure) {
			const { code } = asKeyFlowError(failure);
			if (code === "notFound" && step?.direction === "on" && onGone) {
				update({ password: "", busy: false });
				onGone();
				return false;
			}
			if (code !== "notFound" || step?.direction !== "send")
				return no(`errors.${enableFailureFor(code)}`);
			const session = { signIn, dropCode };
			const proof = await provePassword({ ...account, api, password, session });
			if (!proof.ok) return no(`errors.${WORDS[proof.reason]}`);
			holder.proved(proof.secret);
		}
		update({ password: "", busy: false });
		return true;
	}
	const type = (text: string) =>
		update({ password: text, error: null, failed: false });
	return { password, type, busy, error, failed, check };
}
