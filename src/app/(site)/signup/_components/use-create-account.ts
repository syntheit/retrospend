"use client";

import { useTranslations } from "next-intl";
import { useCallback } from "react";
import { authClient } from "~/lib/auth-client";
import {
	useNewPasswordText,
	useSignInWithPassword,
} from "~/lib/protection/use-sign-in-secret";

const messageOf = (error: unknown, fallback: string) =>
	(error instanceof Error && error.message) || fallback;

/**
 * Signs up and signs in. The password stays in the browser: sign-up sends the
 * credential text made from it, and the sign-in the secret. Answers what to
 * show when it failed, or null once the person is signed in.
 */
export function useCreateAccount() {
	const t = useTranslations("auth");
	const newPasswordText = useNewPasswordText();
	const signInWithPassword = useSignInWithPassword();
	return useCallback(
		async (input: {
			email: string;
			password: string;
			name: string;
			username: string;
		}): Promise<string | null> => {
			const { email, password, name, username } = input;
			let credential: string;
			try {
				credential = await newPasswordText(password);
			} catch (e) {
				return messageOf(e, t("signUpFailed"));
			}
			const made = await authClient.signUp.email({
				email: email.trim().toLowerCase(),
				password: credential,
				name: name.trim(),
				// @ts-expect-error - username is a custom field configured in better-auth
				username: username.trim().toLowerCase(),
			});
			if (made.error) return made.error.message || t("signUpFailed");
			try {
				const { error } = (await signInWithPassword(email, password)).result;
				return error ? error.message || t("accountCreatedSignInFailed") : null;
			} catch (e) {
				return messageOf(e, t("accountCreatedSignInFailed"));
			}
		},
		[newPasswordText, signInWithPassword, t],
	);
}
