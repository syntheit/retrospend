"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";
import { useSignOut } from "~/components/shell/use-account";
import { Button } from "~/components/ui/button";
import { Empty } from "~/components/ui/empty-state";
import { settingsHref } from "~/lib/nav";
import { api } from "~/trpc/react";
import { ProtectedAccountContext } from "./protected-account";

/** The pages that work for a protected account; the admin's pages are added. */
const OPEN = ["/settings", "/profile"];

/**
 * What a protected account gets instead of the app shell: its personal data is
 * read in the phone app, so every page but Settings, Profile and (for an admin)
 * Admin and the feedback inbox is one notice. Sending feedback is refused, so
 * it has no link. The app shell is not mounted, because its bars, palette
 * and sheets ask for routes the server refuses.
 */
export function ProtectedShell({
	isAdmin,
	children,
}: {
	isAdmin: boolean;
	children: ReactNode;
}) {
	const t = useTranslations("shell.account");
	const pathname = usePathname();
	const signOut = useSignOut();
	const { data: flags } = api.system.getFeatureFlags.useQuery(undefined, {
		enabled: isAdmin,
	});
	const inbox = isAdmin && flags?.feedbackEnabled === true;
	const links = [
		{ href: "/settings", label: t("settings") },
		{ href: "/profile", label: t("profile") },
		...(isAdmin ? [{ href: "/admin", label: t("admin") }] : []),
		...(inbox ? [{ href: "/feedback", label: t("feedbackInbox") }] : []),
	];
	// The inbox opens by its address even when feedback is off, as today.
	const open = [...OPEN, ...(isAdmin ? ["/admin", "/feedback"] : [])].some(
		(p) => pathname === p || pathname.startsWith(`${p}/`),
	);

	return (
		<ProtectedAccountContext value>
			<div className="flex h-svh w-full flex-col overflow-hidden bg-bg text-fg">
				<nav className="flex shrink-0 flex-wrap justify-end gap-1 px-gutter pt-2">
					{links.map((l) => (
						<Button asChild key={l.href} kind="ghost" size="sm">
							<Link
								aria-current={pathname === l.href ? "page" : undefined}
								href={l.href}
							>
								{l.label}
							</Link>
						</Button>
					))}
					<Button kind="ghost" onClick={() => void signOut()} size="sm">
						{t("signOut")}
					</Button>
				</nav>
				<main
					className="flex min-w-0 flex-1 flex-col overflow-hidden"
					id="main-content"
				>
					{open ? children : <ProtectedNotice />}
				</main>
			</div>
		</ProtectedAccountContext>
	);
}

function ProtectedNotice() {
	const t = useTranslations("protection.web");
	return (
		<Empty
			action={
				<Button asChild kind="secondary" size="sm">
					<Link href={settingsHref("security")}>{t("action")}</Link>
				</Button>
			}
			className="flex-1 justify-center"
			hint={t("body")}
			title={t("title")}
		/>
	);
}
