"use client";

import Link from "next/link";
import { useTranslations } from "next-intl";
import { AuthPanel } from "~/app/(site)/_components/auth-panel";
import { Button } from "~/components/ui/button";
import { api } from "~/trpc/react";
import { MailedLinkPage } from "../_components/mailed-link-page";

/**
 * Where the old mailbox's link leads: it stops a pending email change, or
 * brings the old address back after a confirmed one
 * (services/email-change-undo.ts), and the way on is a new password.
 */
export default function RevertEmailPage() {
	const t = useTranslations("emailChange");
	const { mutateAsync } = api.auth.revertEmailChange.useMutation();
	const signIn = (
		<Button asChild className="w-full" kind="secondary">
			<Link href="/login">{t("signIn")}</Link>
		</Button>
	);
	return (
		<MailedLinkPage
			act={(token) => mutateAsync({ token })}
			body={t("stop.body")}
			button={t("stop.button")}
			done={({ outcome, needsRecoveryKey }) => (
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
						{signIn}
					</div>
				</AuthPanel>
			)}
			failed={(why) => (
				<AuthPanel
					description={t(`failed.${why}`)}
					title={t("failed.title")}
					tone="danger"
				>
					{signIn}
				</AuthPanel>
			)}
			retry={t("failed.other")}
			title={t("stop.title")}
		/>
	);
}
