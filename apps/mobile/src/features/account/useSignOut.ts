import { useTranslations } from "use-intl";
import { useSession } from "@/auth/session";
import { showAlert } from "@/ui/alert";

/**
 * Sign out, asking first when changes made on this phone have not synced
 * yet: signing out drops them. Shared by the account sheet and Settings.
 * `afterSignOut` runs once the session has ended (Settings uses it to forget
 * the server, so Change server never leaves a session behind). `lastCopy`: this
 * phone may hold what the server does not have at all, so it always asks.
 */
export function useSignOut(
	afterSignOut?: () => Promise<void> | void,
	lastCopy = false,
) {
	const t = useTranslations("mobile.account");
	const tc = useTranslations("mobile.common");
	const { signOut, unsyncedCount } = useSession();
	const finish = async (discardUnsynced: number) => {
		const out = await signOut({ discardUnsynced });
		// A change came in since it was counted: nothing has happened yet.
		if (out === "unsent") return ask();
		if (out === "left") showAlert(t("signOut"), t("signOutUnfinished"));
		await afterSignOut?.();
	};
	const ask = async (): Promise<void> => {
		// Null: the outbox cannot be read, so nobody can say what is in it.
		const count = await unsyncedCount().catch(() => null);
		if (count === 0 && !lastCopy) return finish(0);
		const told = lastCopy ? [t("onlyCopy")] : [];
		if (count === null) told.push(t("unsyncedUnknown"));
		else if (count > 0) told.push(t("unsynced", { count }));
		showAlert(t("signOut"), told.join(" "), [
			{ text: tc("cancel"), style: "cancel" },
			{
				// Nothing waiting, nothing to say it discards.
				text: count === 0 ? t("signOut") : t("signOutDiscard"),
				style: "destructive",
				onPress: () => finish(count ?? Number.POSITIVE_INFINITY),
			},
		]);
	};
	return ask;
}
