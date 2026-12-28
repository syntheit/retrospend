"use client";

import Link from "next/link";
import { useTranslations } from "next-intl";
import { AuthPanel } from "~/app/(site)/_components/auth-panel";
import { Button } from "~/components/ui/button";
import { api } from "~/trpc/react";
import { MailedLinkPage } from "../_components/mailed-link-page";

/** Where the link mailed to the new address of an email change leads. */
export default function ConfirmEmailPage() {
	const t = useTranslations("emailChange");
	const { mutateAsync } = api.auth.confirmEmailChange.useMutation();
	return (
		<MailedLinkPage
			act={(token) => mutateAsync({ token })}
			button={t("confirm.button")}
			done={() => (
				<AuthPanel
					description={t("confirm.doneBody")}
					title={t("confirm.doneTitle")}
					tone="positive"
				>
					<Button asChild className="w-full" kind="primary">
						<Link href="/">{t("continue")}</Link>
					</Button>
				</AuthPanel>
			)}
			failed={(why) => (
				<AuthPanel
					description={why === "dead" ? t("confirm.dead") : t(`failed.${why}`)}
					title={t("confirm.failedTitle")}
					tone="danger"
				>
					<Button asChild className="w-full" kind="secondary">
						<Link href="/">{t("continue")}</Link>
					</Button>
				</AuthPanel>
			)}
			retry={t("failed.other")}
			title={t("confirm.title")}
		/>
	);
}
