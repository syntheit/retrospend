"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { Suspense, useRef, useState } from "react";
import { AuthPanel } from "~/app/(site)/_components/auth-panel";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { authClient } from "~/lib/auth-client";
import type { SignInAttempt } from "~/lib/protection/password";
import { useSignInWithPassword } from "~/lib/protection/use-sign-in-secret";
import { safeRedirect } from "~/lib/safe-redirect";
import { api } from "~/trpc/react";
import { AuthenticatorStep, BackupCodeStep } from "./login-two-factor";
import { useTriesRefusal } from "./use-tries-refusal";

function LoginFormInner() {
	const t = useTranslations("auth");
	const tooMany = useTriesRefusal();
	const searchParams = useSearchParams();
	// `redirect` comes from in-app links, `callbackUrl` from the proxy when a
	// signed-out visitor opens a protected page (the device page keeps its
	// user_code this way). Both are same-site paths only.
	const redirectTo = safeRedirect(
		searchParams.get("redirect") ?? searchParams.get("callbackUrl"),
	);
	const [email, setEmail] = useState("");
	const [password, setPassword] = useState("");
	const [isLoading, setIsLoading] = useState(false);
	const [error, setError] = useState("");

	const [show2FA, setShow2FA] = useState(false);
	const [totpCode, setTotpCode] = useState("");
	// Second step with a saved backup code instead of the authenticator app
	const [useBackupCode, setUseBackupCode] = useState(false);
	const [backupCode, setBackupCode] = useState("");

	const signInWithPassword = useSignInWithPassword();
	// What a sign-in with a two-factor code still has to do once the code is in.
	const afterCode = useRef<SignInAttempt["afterCode"]>(null);
	const { data: appFeatures } = api.auth.getAppFeatures.useQuery();

	const signIn = async () => {
		setIsLoading(true);
		setError("");

		try {
			// Derived in this browser (a moment, seconds on a slow one): the
			// password itself only goes for an account that has not moved yet.
			let attempt: SignInAttempt;
			try {
				attempt = await signInWithPassword(email, password);
			} catch (e) {
				setError(e instanceof Error ? e.message : t("unexpectedError"));
				return;
			}
			const { result } = attempt;
			afterCode.current = attempt.afterCode;

			if (result.error) {
				// Check if 2FA is required
				if (
					result.error.message?.toLowerCase().includes("two factor") ||
					result.error.message?.toLowerCase().includes("2fa") ||
					(result.error.status === 403 &&
						result.error.message?.toLowerCase().includes("two"))
				) {
					setShow2FA(true);
					setError("");
				} else {
					setError(
						tooMany(result.error) ?? (result.error.message || t("loginFailed")),
					);
				}
			} else {
				// Some versions of better-auth return it in data
				if (
					(result.data as { twoFactorRedirect?: boolean })?.twoFactorRedirect
				) {
					setShow2FA(true);
					setError("");
				} else {
					window.location.href = redirectTo;
				}
			}
		} catch (_) {
			setError(t("unexpectedError"));
		} finally {
			setIsLoading(false);
		}
	};

	const handleSubmit = (e: React.FormEvent) => {
		e.preventDefault();
		void signIn();
	};

	const finishWithCode = async () => {
		await afterCode.current?.();
		window.location.href = redirectTo;
	};

	const handleVerify2FA = async (
		e?: React.FormEvent,
		codeToVerify?: string,
	) => {
		if (e) e.preventDefault();
		if (isLoading) return;

		const code = codeToVerify || totpCode;
		if (code.length !== 6) return;

		setIsLoading(true);
		setError("");

		try {
			const result = await authClient.twoFactor.verifyTotp({
				code: code,
			});

			if (result.error) {
				setError(
					tooMany(result.error) ??
						(result.error.message || t("invalidAuthenticatorCode")),
				);
			} else {
				await finishWithCode();
			}
		} catch (_) {
			setError(t("unexpectedErrorVerification"));
		} finally {
			setIsLoading(false);
		}
	};

	const handleVerifyBackupCode = async (e: React.FormEvent) => {
		e.preventDefault();
		if (isLoading) return;

		const code = backupCode.trim();
		if (!code) return;

		setIsLoading(true);
		setError("");

		try {
			const result = await authClient.twoFactor.verifyBackupCode({ code });

			if (result.error) {
				setError(
					tooMany(result.error) ??
						(result.error.message || t("invalidBackupCode")),
				);
			} else {
				await finishWithCode();
			}
		} catch (_) {
			setError(t("unexpectedErrorVerification"));
		} finally {
			setIsLoading(false);
		}
	};

	const switch2FAMethod = (backup: boolean) => {
		setUseBackupCode(backup);
		setTotpCode("");
		setBackupCode("");
		setError("");
	};

	if (show2FA && useBackupCode) {
		return (
			<BackupCodeStep
				backupCode={backupCode}
				error={error}
				isLoading={isLoading}
				onBack={() => {
					switch2FAMethod(false);
					setShow2FA(false);
				}}
				onSubmit={handleVerifyBackupCode}
				onUseAuthenticator={() => switch2FAMethod(false)}
				setBackupCode={setBackupCode}
			/>
		);
	}

	if (show2FA) {
		return (
			<AuthenticatorStep
				error={error}
				isLoading={isLoading}
				onBack={() => {
					setShow2FA(false);
					setTotpCode("");
				}}
				onComplete={(code) => handleVerify2FA(undefined, code)}
				onSubmit={handleVerify2FA}
				onUseBackupCode={() => switch2FAMethod(true)}
				setTotpCode={setTotpCode}
				totpCode={totpCode}
			/>
		);
	}
	return (
		<div className="bg-background flex min-h-screen items-center justify-center px-4">
			<AuthPanel
				description={t("signInDescription")}
				title={t("welcomeToRetrospend")}
			>
				<form className="space-y-4" onSubmit={handleSubmit}>
					<div className="space-y-2">
						<Label htmlFor="email">{t("email")}</Label>
						<Input
							disabled={isLoading}
							id="email"
							onChange={(e) => setEmail(e.target.value)}
							placeholder={t("enterYourEmail")}
							required
							type="email"
							value={email}
						/>
					</div>
					<div className="space-y-2">
						<div className="flex items-center justify-between">
							<Label htmlFor="password">{t("password")}</Label>
							{appFeatures?.isEmailEnabled && (
								<Link
									className="text-primary text-sm font-medium hover:underline"
									href="/auth/forgot-password"
									tabIndex={-1}
								>
									{t("forgotYourPassword")}
								</Link>
							)}
						</div>
						<Input
							disabled={isLoading}
							id="password"
							onChange={(e) => setPassword(e.target.value)}
							placeholder={t("enterYourPassword")}
							required
							type="password"
							value={password}
						/>
					</div>
					{error && <div className="text-destructive text-sm">{error}</div>}
					<Button className="w-full" disabled={isLoading} type="submit">
						{isLoading ? t("signingIn") : t("signIn")}
					</Button>
				</form>
				<div className="mt-4 text-center">
					<p className="text-muted-foreground text-sm">
						{t("dontHaveAccount")}{" "}
						<Link
							className="text-primary font-medium hover:underline"
							href={
								redirectTo === "/home"
									? "/signup"
									: `/signup?redirect=${encodeURIComponent(redirectTo)}`
							}
						>
							{t("signUp")}
						</Link>
					</p>
				</div>
			</AuthPanel>
		</div>
	);
}

export function LoginForm() {
	return (
		<Suspense
			fallback={
				<div className="bg-background flex min-h-screen items-center justify-center px-4">
					<div className="flex w-full max-w-md items-center justify-center p-12">
						<div className="border-primary h-8 w-8 animate-spin rounded-full border-4 border-t-transparent" />
					</div>
				</div>
			}
		>
			<LoginFormInner />
		</Suspense>
	);
}
