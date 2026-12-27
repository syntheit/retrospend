"use client";

import { TRPCClientError } from "@trpc/client";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { Suspense, useEffect, useRef, useState } from "react";
import { AuthPanel } from "~/app/(site)/_components/auth-panel";
import { Button } from "~/components/ui/button";
import { api, type RouterOutputs } from "~/trpc/react";

type Result = RouterOutputs["auth"]["revertEmailChange"];
type Failure = "dead" | "taken" | "other";

function failureOf(error: unknown): Failure {
	const code = error instanceof TRPCClientError ? error.data?.code : undefined;
	if (code === "NOT_FOUND") return "dead";
	return code === "CONFLICT" ? "taken" : "other";
}

/**
 * Where the old mailbox's link leads: it stops a pending email change, or
 * brings the old address back after a confirmed one
 * (services/email-change-undo.ts), and the way on is a new password.
 */
function RevertEmailInner() {
	const t = useTranslations("emailChange");
	const token = useSearchParams().get("token");
	const { mutateAsync } = api.auth.revertEmailChange.useMutation();
	const [result, setResult] = useState<Result>();
	const [failure, setFailure] = useState<Failure | undefined>(
		token ? undefined : "dead",
	);
	// The link works once, so it is followed once, also when effects run twice.
	const followed = useRef(false);

	useEffect(() => {
		if (!token || followed.current) return;
		followed.current = true;
		mutateAsync({ token }).then(setResult, (error) =>
			setFailure(failureOf(error)),
		);
	}, [token, mutateAsync]);

	if (result) {
		const { outcome, needsRecoveryKey } = result;
		return (
			<AuthPanel
				description={
					outcome === "stopped"
						? t("stopped.body")
						: t(needsRecoveryKey ? "undone.bodyRecoveryKey" : "undone.body")
				}
				title={t(outcome === "stopped" ? "stopped.title" : "undone.title")}
				tone="positive"
			>
				<div className="flex w-full flex-col gap-2">
					<Button asChild className="w-full" kind="primary">
						<Link href="/auth/forgot-password">{t("resetPassword")}</Link>
					</Button>
					<Button asChild className="w-full" kind="secondary">
						<Link href="/login">{t("signIn")}</Link>
					</Button>
				</div>
			</AuthPanel>
		);
	}
	if (failure)
		return (
			<AuthPanel
				description={t(`failed.${failure}`)}
				title={t("failed.title")}
				tone="danger"
			>
				<Button asChild className="w-full" kind="secondary">
					<Link href="/login">{t("signIn")}</Link>
				</Button>
			</AuthPanel>
		);
	return <AuthPanel busy title={t("working")} />;
}

export default function RevertEmailPage() {
	return (
		<div className="bg-bg flex min-h-screen items-center justify-center px-4">
			<Suspense>
				<RevertEmailInner />
			</Suspense>
		</div>
	);
}
