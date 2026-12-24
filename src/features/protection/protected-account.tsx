"use client";

import { useTranslations } from "next-intl";
import { createContext, useContext } from "react";
import { cn } from "~/lib/cn";

/**
 * Whether the signed-in account is protected, as the server said when it drew
 * the layout (ProtectedShell provides it). False everywhere else. A screen
 * that would call a refused route reads this instead of calling it.
 */
export const ProtectedAccountContext = createContext(false);

export const useProtectedAccount = () => useContext(ProtectedAccountContext);

/** The short reason beside a control that is off while protected (K0 decision 6). */
export function LockedReason({
	id,
	className,
}: {
	id?: string;
	className?: string;
}) {
	const t = useTranslations("protection.web");
	return (
		<p className={cn("text-fg-2 text-small", className)} id={id}>
			{t("locked")}
		</p>
	);
}
