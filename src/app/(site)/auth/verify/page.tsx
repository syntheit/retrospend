"use client";

import Link from "next/link";
import { useTranslations } from "next-intl";
import { AuthPanel } from "~/app/(site)/_components/auth-panel";
import { Button } from "~/components/ui/button";
import { api } from "~/trpc/react";
import { MailedLinkPage } from "../_components/mailed-link-page";

/** Where the link of a verification mail leads. */
export default function VerifyEmailPage() {
	const t = useTranslations("emailChange");
	const { mutateAsync } = api.auth.verifyEmail.useMutation();
	return (
		<MailedLinkPage
			act={(token) => mutateAsync({ token })}
			button={t("verify.button")}
			done={() => (
				<AuthPanel title={t("verify.doneTitle")} tone="positive">
					<Button asChild className="w-full" kind="primary">
						<Link href="/">{t("continue")}</Link>
					</Button>
				</AuthPanel>
			)}
			failed={(why) => (
				<AuthPanel
					description={why === "dead" ? t("verify.dead") : t(`failed.${why}`)}
					title={t("verify.failedTitle")}
					tone="danger"
				>
					<Button asChild className="w-full" kind="secondary">
						<Link href="/">{t("continue")}</Link>
					</Button>
				</AuthPanel>
			)}
			retry={t("failed.other")}
			title={t("verify.title")}
		/>
	);
}
