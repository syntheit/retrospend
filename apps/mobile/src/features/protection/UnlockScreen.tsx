import { asKeyFlowError, enableFailureFor } from "@retrospend/crypto/client";
import { useRouter } from "expo-router";
import { useState } from "react";
import { useTranslations } from "use-intl";
import { useSession } from "@/auth/session";
import { useSignOut } from "@/features/account/useSignOut";
import { StepError } from "@/features/settings/protection/EnableSteps";
import { keyHolderFor } from "@/protection/key-holder";
import { Button } from "@/ui/Button";
import { Screen } from "@/ui/Screen";
import { TextField } from "@/ui/TextField";

/**
 * Unlock Retrospend: a signed-in phone whose account is protected and that
 * holds no keys (a fresh keystore, keys that changed). The password opens them
 * once and the app takes over; the recovery key and signing out are the other
 * ways on. The routes show it (app/_layout.tsx) and take it away by themselves.
 */
export function UnlockScreen() {
	const t = useTranslations("protection");
	const ts = useTranslations("mobile.signIn");
	const ta = useTranslations("mobile.account");
	const router = useRouter();
	const signOut = useSignOut();
	const { api, baseUrl, state } = useSession();
	const me = state.status === "signedIn" ? state.me : null;
	const [password, setPassword] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	async function unlock() {
		if (busy || password === "" || !api || !baseUrl || !me) return;
		setBusy(true);
		setError(null);
		try {
			await keyHolderFor({ baseUrl, userId: me.id }).unlock(
				password,
				api.protection,
			);
			setPassword("");
		} catch (failure) {
			setError(t(`errors.${enableFailureFor(asKeyFlowError(failure).code)}`));
		} finally {
			setBusy(false);
		}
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
