import { asKeyFlowError, enableFailureFor } from "@retrospend/crypto/client";
import { useRouter } from "expo-router";
import { useState } from "react";
import { useTranslations } from "use-intl";
import { forgetKeySet } from "@/auth/device-records";
import { useSession } from "@/auth/session";

import { useSignOut } from "@/features/account/useSignOut";
import { StepError } from "@/features/settings/protection/EnableSteps";
import {
	endProtectionWithoutKeys,
	offerToEnd,
} from "@/protection/endProtection";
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
 * person may then end protection on this phone, where that can be offered
 * (endProtection.ts), or sign out, which says that this may be the only copy.
 */
export function UnlockScreen() {
	const t = useTranslations("protection");
	const ts = useTranslations("mobile.signIn");
	const ta = useTranslations("mobile.account");
	const tc = useTranslations("mobile.common");
	const router = useRouter();
	const { api, baseUrl, state } = useSession();
	const me = state.status === "signedIn" ? state.me : null;
	const [password, setPassword] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	/** The server said that it has no key set, and nothing else since. */
	const [noKeys, setNoKeys] = useState(false);
	const [offer, setOffer] = useState<{ waiting: number } | null>(null);
	const signOut = useSignOut(undefined, noKeys);
	const account = baseUrl && me && api ? { baseUrl, userId: me.id, api } : null;

	async function unlock() {
		if (busy || password === "" || !account) return;
		setBusy(true);
		setError(null);
		setOffer(null);
		const holder = keyHolderFor(account);
		try {
			await holder.unlock(password, account.api.protection);
			setPassword("");
		} catch (failure) {
			const { code } = asKeyFlowError(failure);
			if (code === "notFound") {
				setError(t("unlock.noKeys"));
				setNoKeys(true);
				setOffer(await offerToEnd(account).catch(() => null));
			} else {
				if (code === "wrongPassword") setNoKeys(false);
				// A protected account has moved: a server that says otherwise lies, and
				// must not send the person to its web page.
				const words = enableFailureFor(code);
				setError(t(`errors.${words === "notMoved" ? "failed" : words}`));
			}
		} finally {
			setBusy(false);
		}
	}

	function askTurnOff({ waiting }: { waiting: number }) {
		if (!account) return;
		const told = [t("unlock.turnOffWarning")];
		if (waiting > 0) told.push(t("unlock.waitingSent", { count: waiting }));
		showAlert(t("unlock.turnOffConfirm"), told.join(" "), [
			{ text: tc("cancel"), style: "cancel" },
			{
				text: t("unlock.turnOff"),
				style: "destructive",
				onPress: async () => {
					setBusy(true);
					const ended = await endProtectionWithoutKeys(account).catch(
						() => false,
					);
					setBusy(false);
					if (!ended) return setError(t("errors.failed"));
					// The set this phone knew is gone with it: the person may turn on
					// again. Not forgotten only means the phone still refuses that.
					await forgetKeySet(account).catch(() => undefined);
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
			{offer ? (
				<TextAction
					disabled={busy}
					label={t("unlock.turnOff")}
					onPress={() => askTurnOff(offer)}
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
