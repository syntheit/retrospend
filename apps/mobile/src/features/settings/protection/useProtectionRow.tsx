import { useMemo, useRef, useState } from "react";
import { useTranslations } from "use-intl";
import { phoneEnableCallbacks } from "@/auth/enable";
import { preloginLookup } from "@/auth/prelogin-lookup";
import { useSession } from "@/auth/session";
import { getPrimitives } from "@/crypto/native";
import { useOpenSettingsRoute } from "@/layout/settingsPath";
import { secureStore } from "@/lib/secure-store";
import { keyHolderFor } from "@/protection/key-holder";
import { useLifecycle } from "@/protection/lifecycle-context";
import { rememberMadeSet } from "@/protection/made-keys";
import { useProtected } from "@/protection/useProtected";
import { ListRow, NavEnd } from "@/ui/List";
import { Skeleton } from "@/ui/Skeleton";
import { SHEET_LEAVES_MS } from "@/ui/sheetContext";
import { TextAction } from "@/ui/TextAction";
import { EnableSheet } from "./EnableSheet";
import { protectionRun } from "./run";
import { useDoubt } from "./useDoubt";
import { useNewKey } from "./useNewKey";
import { useProtectionRun } from "./useProtectionRun";
import { useProtectionStatus } from "./useProtectionStatus";
import { useSendsNoEmail } from "./useSendsNoEmail";
import { useTurnedOffElsewhere, useWayOut } from "./useTurnedOffElsewhere";

/**
 * The Advanced protection row of Security and its enable sheet, apart because
 * the row sits in a list group and the sheet must not. Both are null until the
 * server says it offers protection (a flag that has not loaded, or is off,
 * shows nothing), so the row fails closed. Then: loading, could not load with
 * Try again, off (Turn on, or the reason it cannot be turned on yet) or keys
 * ready, which opens the protection page: turning on is a button there. Keys
 * that another device made are not ready: turning on starts with making new
 * ones here, in their place. The row reads again whenever the sheet closes or hands over to the page.
 */
export function useProtectionRow() {
	const t = useTranslations("protection");
	const { api, baseUrl, state, signIn, verifyCode } = useSession();
	const me = state.status === "signedIn" ? state.me : null;
	const { status, reload } = useProtectionStatus(
		me ? api : null,
		baseUrl,
		me?.id,
	);
	const [open, setOpen] = useState(false);
	const noEmail = useSendsNoEmail(me ? api : null);
	const newKey = useNewKey();
	const lifecycle = useLifecycle();
	const protectedNow = useProtected();
	const openRoute = useOpenSettingsRoute();
	const { scope } = useProtectionRun();
	const { doubt, isUnread } = useDoubt();
	const elsewhere = useTurnedOffElsewhere() !== null;
	const isAgain = useWayOut() === "again";
	// Read when signing in again is needed: the session value changes on every state change.
	const session = useRef({ signIn, verifyCode });
	session.current = { signIn, verifyCode };
	const isForeign = useRef(false);
	isForeign.current = status === "foreign";
	const meId = me?.id;
	const email = me?.email;
	// One set of callbacks for the sheet's life: it remembers the drafts it made.
	const callbacks = useMemo(
		() =>
			api && baseUrl && meId && email
				? phoneEnableCallbacks(
						{
							api: api.protection,
							baseUrl,
							email,
							userId: meId,
							me: (o) => api.platform.me(undefined, o),
							prelogin: (address) => preloginLookup(baseUrl, address)(),
							session: () => session.current,
							adopt: keyHolderFor({ baseUrl, userId: meId }).adopt,
							replaces: () => isForeign.current,
							remember: (made) =>
								rememberMadeSet({ baseUrl, userId: meId }, made),
						},
						{ primitives: getPrimitives, store: secureStore },
					)
				: null,
		[api, baseUrl, meId, email],
	);
	const title = t("row.title");
	// Neither On nor Off while nobody knows, or while the server and this phone
	// disagree: the page says which.
	if (me && lifecycle && (doubt || elsewhere))
		return {
			row: (
				<ListRow
					end={<NavEnd />}
					onPress={() => openRoute("protection")}
					sub={
						elsewhere
							? t(isAgain ? "elsewhere.rowAgain" : "elsewhere.row")
							: undefined
					}
					title={title}
				/>
			),
			sheet: null,
		};
	// Known on the phone, so it shows with no server.
	if (me && lifecycle && protectedNow)
		return {
			row: (
				<ListRow
					end={<NavEnd value={t("row.on")} />}
					onPress={() => openRoute("protection")}
					title={title}
				/>
			),
			sheet: null,
		};
	if (!me || status === "hidden" || status === "away")
		return { row: null, sheet: null };

	/** To the protection page, with the screen that says what turning on does. */
	const turnOn = () => {
		// Refused when the account changed while the last sheet left.
		if (protectionRun.show(scope, "on")) openRoute("protection");
	};
	const verified = me.emailVerified;
	const row =
		status === "loading" || isUnread ? (
			<ListRow sub={<Skeleton shape="line" width="33%" />} title={title} />
		) : status === "error" ? (
			<ListRow
				end={
					<TextAction label={t("row.retry")} onPress={() => void reload()} />
				}
				sub={t("row.loadFailed")}
				title={title}
			/>
		) : status === "keyed" && lifecycle ? (
			<ListRow
				end={<NavEnd value={t("row.off")} />}
				onPress={() => openRoute("protection")}
				sub={t("row.keysReady")}
				title={title}
			/>
		) : status === "keyed" ? (
			<ListRow
				end={
					newKey.open ? (
						<TextAction label={t("row.makeNewKey")} onPress={newKey.open} />
					) : undefined
				}
				sub={t("row.keysReady")}
				title={title}
			/>
		) : (
			<ListRow
				end={verified ? <NavEnd value={t("row.turnOn")} /> : undefined}
				onPress={
					verified && callbacks
						? () => {
								setOpen(true);
							}
						: undefined
				}
				sub={
					verified
						? t(status === "foreign" ? "row.foreignKeys" : "row.off")
						: t(noEmail ? "row.askAdminToVerify" : "row.verifyEmailFirst")
				}
				title={title}
			/>
		);
	const sheet = (
		<>
			{callbacks ? (
				<EnableSheet
					account={me.email}
					makeKeys={callbacks.makeKeys}
					noEmail={noEmail}
					onClose={() => {
						setOpen(false);
						void reload();
					}}
					onContinue={
						lifecycle
							? () => {
									setOpen(false);
									// The account has keys now.
									void reload();
									// The next sheet waits for this one to leave.
									setTimeout(turnOn, SHEET_LEAVES_MS);
								}
							: undefined
					}
					save={callbacks.save}
					twoFactor={me.twoFactorEnabled}
					visible={open}
				/>
			) : null}
			{newKey.sheet}
		</>
	);
	return { row, sheet };
}
