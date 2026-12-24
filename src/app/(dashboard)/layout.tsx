import { isProtected } from "@retrospend/api-contract/protection-state";
import type { Metadata } from "next";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import type { ReactNode } from "react";
import { MoneyPrefsProvider } from "~/components/money/use-money-locale";
import { RecurringModalProvider } from "~/components/recurring-modal-provider";
import { RevisionHistoryProvider } from "~/components/revision-history-provider";
import { AppShell } from "~/components/shell/app-shell";
import { EntrySheetsProvider } from "~/features/entry/provider";
import { ProtectedShell } from "~/features/protection/protected-shell";
import { LocaleSync } from "~/i18n/locale-sync";
import { DeviceEngineLifecycle } from "~/lib/device-engine/react";
import { getWebSession } from "~/server/better-auth/web-session";
import { db } from "~/server/db";
import { api, HydrateClient } from "~/trpc/server";

export const metadata: Metadata = {
	title: {
		default: "Dashboard",
		template: "%s - Retrospend",
	},
};

export default async function Layout({ children }: { children: ReactNode }) {
	const session = await getWebSession(await headers());

	// Disabled accounts are treated as signed out (the login page does the same,
	// so this cannot loop).
	if (!session || !session.user.isActive) {
		redirect("/login");
	}

	// Sync DB language preference -> locale cookie
	const cookieStore = await cookies();
	const currentCookie = cookieStore.get("locale")?.value;
	const user = await db.user.findUnique({
		where: { id: session.user.id },
		select: { language: true },
	});

	const locale = (
		<>
			<LocaleSync
				cookieLocale={currentCookie}
				dbLocale={user?.language ?? "en"}
			/>
			<DeviceEngineLifecycle />
		</>
	);

	// A protected account reads its data on the phone. Nothing here may ask for
	// it: the server refuses, so there is no settings prefetch and no app shell.
	if (isProtected(session.user.protectionState)) {
		return (
			<>
				{locale}
				<ProtectedShell
					isAdmin={(session.user as { role?: string }).role === "ADMIN"}
				>
					{children}
				</ProtectedShell>
			</>
		);
	}

	// Settings used by every dashboard page. Awaited so the browser hydrates
	// with the same settings the server rendered with.
	await api.settings.getGeneral.prefetch();

	return (
		<HydrateClient>
			{locale}
			<MoneyPrefsProvider>
				<EntrySheetsProvider>
					<RecurringModalProvider>
						<RevisionHistoryProvider>
							<AppShell>{children}</AppShell>
						</RevisionHistoryProvider>
					</RecurringModalProvider>
				</EntrySheetsProvider>
			</MoneyPrefsProvider>
		</HydrateClient>
	);
}
