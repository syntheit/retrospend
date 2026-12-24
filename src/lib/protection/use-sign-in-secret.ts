"use client";

import { useTranslations } from "next-intl";
import { useCallback } from "react";
import { authClient } from "~/lib/auth-client";
import {
	newPasswordText,
	type SignInAttempt,
	sessionSecret,
	signInWithPassword,
} from "./password";
import {
	accountIsKeyed,
	PasswordRotationError,
	rotatePassword,
	SignInSecretError,
} from "./sign-in-secret";

/** The sign-in form words a refusal as a sign-in; the prompts inside the app say what they could not check. */
function useMessage(
	namespace: "signInSecret" | "passwordCheck" = "passwordCheck",
) {
	const t = useTranslations(`settingsV2.${namespace}`);
	const field = useTranslations("settingsV2.password");
	return useCallback(
		(error: unknown): Error => {
			const code =
				error instanceof SignInSecretError ? error.code : "unavailable";
			const text =
				code === "wrongPassword"
					? field("wrong")
					: code === "weakPassword"
						? field("weak")
						: t(code);
			return new Error(text, { cause: error });
		},
		[field, t],
	);
}

/**
 * What to say when the server took a request for a typed password
 * (`typed_password_refused`): this page is older than the server, or the
 * account's sign-in changed under it. Null for anything else. Reads a tRPC
 * error and a better-auth one.
 */
export function useReloadMessage() {
	const t = useTranslations("settingsV2.passwordCheck");
	return useCallback(
		(error: unknown): string | null => {
			const e = error as {
				code?: unknown;
				data?: { problem?: unknown } | null;
			} | null;
			return e?.code === "typed_password_refused" ||
				e?.data?.problem === "typed_password_refused"
				? t("reload")
				: null;
		},
		[t],
	);
}

/**
 * Signs in with what was typed (signInWithPassword), for the sign-in and
 * sign-up forms. Rejects with an Error whose message is ready to show.
 */
export function useSignInWithPassword() {
	const message = useMessage("signInSecret");
	return useCallback(
		(email: string, password: string): Promise<SignInAttempt> =>
			signInWithPassword(email, password).catch((e: unknown) => {
				throw message(e);
			}),
		[message],
	);
}

/**
 * A new password as the text to send (newPasswordText), for sign-up, reset and
 * change. Rejects with an Error whose message is ready to show.
 */
export function useNewPasswordText() {
	const message = useMessage();
	return useCallback(
		(password: string) =>
			newPasswordText(password).catch((e: unknown) => {
				throw message(e);
			}),
		[message],
	);
}

/**
 * For prompts inside the app (two-factor, email change, password change,
 * account deletion): the signed-in account's sign-in secret (sessionSecret).
 * Rejects with an Error whose message is ready to show.
 */
export function useSessionSignInSecret() {
	const message = useMessage();
	const { data: session } = authClient.useSession();
	const id = session?.user.id;
	const email = session?.user.email;
	return useCallback(
		(password: string) =>
			(id && email
				? sessionSecret({ id, email }, password)
				: Promise.reject(new SignInSecretError("unavailable"))
			).catch((e: unknown) => {
				throw message(e);
			}),
		[id, email, message],
	);
}

/**
 * For the password change: whether the signed-in account has keys, which it
 * then rotates. Rejects with an Error whose message is ready to show.
 */
export function useAccountIsKeyed() {
	const message = useMessage();
	const { data: session } = authClient.useSession();
	const email = session?.user.email;
	return useCallback(
		() =>
			(email
				? accountIsKeyed(email)
				: Promise.reject(new SignInSecretError("unavailable"))
			).catch((e: unknown) => {
				throw message(e);
			}),
		[email, message],
	);
}

/**
 * For the password change of an account with keys: derives, rewraps and
 * commits in the browser (rotatePassword). Rejects with an Error whose
 * message is ready to show.
 */
export function useRotatePassword() {
	const check = useTranslations("settingsV2.passwordCheck");
	const t = useTranslations("settingsV2.password");
	const { data: session } = authClient.useSession();
	const userId = session?.user.id;
	const email = session?.user.email;
	return useCallback(
		(current: string, next: string) =>
			(userId && email
				? rotatePassword(userId, email, current, next)
				: Promise.reject(new SignInSecretError("unavailable"))
			).catch((e: unknown) => {
				const code =
					e instanceof PasswordRotationError || e instanceof SignInSecretError
						? e.code
						: "unavailable";
				const text =
					code === "wrongPassword"
						? t("wrong")
						: code === "conflict"
							? t("conflict")
							: code === "notOffered"
								? t("locked")
								: code === "weakPassword"
									? t("weak")
									: check(code);
				throw new Error(text, { cause: e });
			}),
		[check, email, t, userId],
	);
}
