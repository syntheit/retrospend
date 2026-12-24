"use client";

import {
	PASSWORD_CHECKS,
	PASSWORD_MIN_LENGTH,
	PROTECTED_PASSWORD_MIN_LENGTH,
	passwordChecks,
} from "@retrospend/api-contract";
import { Check } from "lucide-react";
import { useTranslations } from "next-intl";
import { cn } from "~/lib/cn";

/**
 * The new password's rules as checks that light up while typing (words from
 * the change password sheet). `keyed` is for the password of an account with
 * keys, or about to have them, which is longer.
 */
export function PasswordRules({
	value,
	keyed = false,
}: {
	value: string;
	keyed?: boolean;
}) {
	const t = useTranslations("settingsV2.password");
	const min = keyed ? PROTECTED_PASSWORD_MIN_LENGTH : PASSWORD_MIN_LENGTH;
	const checks = passwordChecks(value, min);
	return (
		<ul aria-label={t("rules")} className="text-meta flex flex-col gap-1">
			{PASSWORD_CHECKS.map((c) => (
				<li
					className={cn(
						"flex items-center gap-2",
						checks[c] ? "text-positive" : "text-fg-3",
					)}
					key={c}
				>
					<Check
						aria-hidden="true"
						className={cn("size-3.5", !checks[c] && "invisible")}
					/>
					{t(`check.${c}`, { min })}
					<span className="sr-only">{checks[c] ? t("met") : t("notMet")}</span>
				</li>
			))}
		</ul>
	);
}
