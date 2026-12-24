import { asKeyFlowError, enableFailureFor } from "@retrospend/crypto/client";
import { useRouter } from "expo-router";
import { useState } from "react";
import { useTranslations } from "use-intl";
import { useSession } from "@/auth/session";
import { forgetKeySet } from "@/auth/sign-in-secret";
import { useSignOut } from "@/features/account/useSignOut";
import { StepError } from "@/features/settings/protection/EnableSteps";
import { endProtectionWithoutKeys } from "@/protection/endProtection";
import { keyHolderFor } from "@/protection/key-holder";
import { showAlert } from "@/ui/alert";
import { Button } from "@/ui/Button";
import { Screen } from "@/ui/Screen";
import { TextAction } from "@/ui/TextAction";
import { TextField } from "@/ui/TextField";

/**
 * Unlock Retrospend: a signed-in phone whose account is protected and that
 * holds no keys (a fresh keystore, keys that changed). The password opens them
 * once and the app takes over; the recovery key and signing out are the other
 * ways on. The routes show it (app/_layout.tsx) and take it away by themselves.
 * When the server says it has no keys for the account, no password can work: the
 * person may then end protection on this phone.
 */
export function UnlockScreen() {
	const t = useTranslations("protection");
	const ts = useTranslations("mobile.signIn");
	const ta = useTranslations("mobile.account");
	const tc = useTranslations("mobile.common");
	const router = useRouter();
	const signOut = useSignOut();
	const { api, baseUrl, state } = useSession();
	const me = state.status === "signedIn" ? state.me : null;
	const [password, setPassword] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [noKeys, setNoKeys] = useState(false);
	const account = baseUrl && me ? { baseUrl, userId: me.id } : null;

	async function unlock() {
		if (busy || password === "" || !api || !account) return;
		setBusy(true);
		setError(null);
		setNoKeys(false);
		const holder = keyHolderFor(account);
		try {
			await holder.unlock(password, api.protection);
			setPassword("");
		} catch (failure) {
			const { code } = asKeyFlowError(failure);
			if (code === "notFound") {
				setError(t("unlock.noKeys"));
				// Keys that are here but cannot be read now are not given up.
				setNoKeys(holder.status() === "none");
			} else {
				// A protected account has moved: a server that says otherwise lies, and
				// must not send the person to its web page.
				const words = enableFailureFor(code);
				setError(t(`errors.${words === "notMoved" ? "failed" : words}`));
			}
		} finally {
			setBusy(false);
		}
	}

	function askTurnOff() {
		if (!account) return;
		showAlert(t("unlock.turnOffConfirm"), undefined, [
			{ text: tc("cancel"), style: "cancel" },
			{
				text: t("unlock.turnOff"),
				style: "destructive",
				onPress: () => {
					endProtectionWithoutKeys(account)
						.catch(() => false)
						.then(async (ended) => {
							if (!ended) return setError(t("errors.failed"));
							// The set this phone knew is gone with it: the person may turn on
							// again. Not forgotten only means the phone still refuses that.
							if (me)
								await forgetKeySet({
									baseUrl: account.baseUrl,
									email: me.email,
								}).catch(() => undefined);
						});
				},
			},
		]);
	}

	return (
		<Screen>
			<TextField
				autoComplete="current-password"
				disabled={busy}
				invalid={error !== null}
				label={ts("password")}
				onChangeText={(text) => {
					setPassword(text);
					setError(null);
				}}
				onSubmitEditing={unlock}
				returnKeyType="go"
				secure
				textContentType="password"
				value={password}
			/>
			<StepError text={error} />
			{noKeys ? (
				<TextAction
					disabled={busy}
					label={t("unlock.turnOff")}
					onPress={askTurnOff}
					tone="danger"
				/>
			) : null}
			<Button
				busy={busy}
				disabled={busy || password === ""}
				label={busy ? t("unlock.unlocking") : t("unlock.submit")}
				onPress={unlock}
			/>
			<Button
				disabled={busy}
				label={t("unlock.useRecoveryKey")}
				onPress={() =>
					router.push({
						pathname: "/forgot-password",
						params: { email: me?.email ?? "" },
					})
				}
				variant="text"
			/>
			<Button
				disabled={busy}
				label={ta("signOut")}
				onPress={() => void signOut()}
				variant="text"
			/>
		</Screen>
	);
}
