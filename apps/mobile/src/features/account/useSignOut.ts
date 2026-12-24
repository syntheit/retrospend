import { useTranslations } from "use-intl";
import type { Discard } from "@/auth/leaving";
import { useSession } from "@/auth/session";
import { showAlert } from "@/ui/alert";

/**
 * Sign out, asking first when changes made on this phone have not synced
 * yet: signing out drops them. Shared by the account sheet and Settings.
 * `afterSignOut` runs once the session has ended (Settings uses it to forget
 * the server, so Change server never leaves a session behind).
 */
export function useSignOut(afterSignOut?: () => Promise<void> | void) {
	const t = useTranslations("mobile.account");
	const tc = useTranslations("mobile.common");
	const { signOut, unsyncedCount } = useSession();
	const finish = async (options?: { discardUnsynced?: Discard }) => {
		if (!(await signOut(options)))
			showAlert(t("signOut"), t("signOutUnfinished"));
		await afterSignOut?.();
	};
	return async () => {
		// Null: the outbox cannot be read, so nobody can say what is in it.
		const count = await unsyncedCount().catch(() => null);
		if (count === 0) {
			await finish();
			return;
		}
		const told =
			count === null ? t("unsyncedUnknown") : t("unsynced", { count });
		showAlert(t("signOut"), told, [
			{ text: tc("cancel"), style: "cancel" },
			{
				text: t("signOutDiscard"),
				style: "destructive",
				onPress: () =>
					finish({ discardUnsynced: count === null ? "everyone" : "mine" }),
			},
		]);
	};
}
