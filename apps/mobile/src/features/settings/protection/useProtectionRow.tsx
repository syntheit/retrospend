import type { ReactNode } from "react";
import { useTranslations } from "use-intl";
import { useSession } from "@/auth/session";
import { useOpenSettingsRoute } from "@/layout/settingsPath";
import { goesOnProtected, useLifecycle } from "@/protection/lifecycle-context";
import { useProtected } from "@/protection/useProtected";
import { ListRow, NavEnd } from "@/ui/List";
import { Skeleton } from "@/ui/Skeleton";
import { TextAction } from "@/ui/TextAction";
import { protectionRun } from "./run";
import { TurnOnSheet } from "./TurnOnSheet";
import { useDoubt } from "./useDoubt";
import { useNewKey } from "./useNewKey";
import { useProtectionRun } from "./useProtectionRun";
import { useProtectionStatus } from "./useProtectionStatus";
import { useSendsEmail } from "./useSendsEmail";
import { useTurnedOffElsewhere, useWayOut } from "./useTurnedOffElsewhere";

/**
 * The Advanced protection row of Security and the sheet that turns it on, apart
 * because the row sits in a list group and the sheet must not. The row is null
 * until the server says it offers protection (a flag that has not loaded, or is
 * off, shows nothing), so it fails closed. Then: loading, could not load with
 * Try again, or off, which opens the sheet (or says why it cannot be turned on
 * yet). `unfinished` is a set that was saved and never turned on with. The sheet
 * does not depend on what the row says: it goes on while protection comes on
 * under it. Once on, in doubt, or turned off elsewhere the row opens the page.
 */
export function useProtectionRow(): { row: ReactNode; sheet: ReactNode } {
	const t = useTranslations("protection");
	const { api, baseUrl, state } = useSession();
	const me = state.status === "signedIn" ? state.me : null;
	const read = useProtectionStatus(me ? api : null, baseUrl, me?.id);
	const email = useSendsEmail(me ? api : null);
	const newKey = useNewKey(() => void read.reload());
	const lifecycle = useLifecycle();
	const protectedNow = useProtected();
	const openRoute = useOpenSettingsRoute();
	const { scope } = useProtectionRun();
	const { doubt, isUnread } = useDoubt();
	const elsewhere = useTurnedOffElsewhere() !== null;
	const isAgain = goesOnProtected(useWayOut());
	const title = t("row.title");
	// Without the wiring nothing can be turned on here: no row offers it.
	if (!me || !lifecycle) return { row: null, sheet: null };
	const sheet = (
		<>
			<TurnOnSheet host="security" onMakeKey={newKey.open} read={read} />
			{newKey.sheet}
		</>
	);
	const toPage = (end: ReactNode, sub?: string) => ({
		row: (
			<ListRow
				end={end}
				onPress={() => openRoute("protection")}
				sub={sub}
				title={title}
			/>
		),
		sheet,
	});
	// Neither On nor Off while nobody knows, or while the server and this phone
	// disagree: the page says which.
	if (doubt || elsewhere)
		return toPage(
			<NavEnd />,
			elsewhere
				? t(isAgain ? "elsewhere.rowAgain" : "elsewhere.row")
				: undefined,
		);
	// Known on the phone, so it shows with no server.
	if (protectedNow) return toPage(<NavEnd value={t("row.on")} />);
	const { status, reload } = read;
	if (status === "hidden" || status === "away") return { row: null, sheet };
	if (status === "loading" || isUnread)
		return {
			row: (
				<ListRow sub={<Skeleton shape="line" width="33%" />} title={title} />
			),
			sheet,
		};
	if (status === "error")
		return {
			row: (
				<ListRow
					end={
						<TextAction label={t("row.retry")} onPress={() => void reload()} />
					}
					sub={t("row.loadFailed")}
					title={title}
				/>
			),
			sheet,
		};
	const verified = me.emailVerified;
	const isOpen = status === "unfinished";
	const says = isOpen
		? "row.notFinished"
		: status === "foreign"
			? "row.foreignKeys"
			: "row.off";
	return {
		row: (
			<ListRow
				end={
					verified ? (
						<NavEnd value={isOpen ? t("row.finish") : t("row.turnOn")} />
					) : undefined
				}
				onPress={
					verified
						? () => protectionRun.show(scope, "on", "security")
						: undefined
				}
				sub={
					verified
						? t(says)
						: t(
								email === "no"
									? "row.askAdminToVerify"
									: "row.verifyEmailFirst",
							)
				}
				title={title}
			/>
		),
		sheet,
	};
}
