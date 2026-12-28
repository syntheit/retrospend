import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useState } from "react";
import { Platform, View } from "react-native";
import { useTranslations } from "use-intl";
import type { AuthFailure } from "@/auth/errors";
import { useServerConnection } from "@/auth/server-connection";
import { useSession } from "@/auth/session";
import { NotReadyNotice } from "@/features/protection/NotReadyNotice";
import { passwordWordsOf } from "@/features/recovery/passwordWords";
import { openWebPage } from "@/features/settings/webPages";
import { HEADER_TITLE_FACE, LARGE_TITLE } from "@/layout/pushedHeader";
import { TEST_IDS } from "@/lib/testIds";
import { useTheme } from "@/theme";
import { Button } from "@/ui/Button";
import { Screen } from "@/ui/Screen";
import { Text } from "@/ui/Text";
import { TextField } from "@/ui/TextField";

type Step = "password" | "code";

// Password managers find the fields by their autofill hints, not their
// labels. Android gets "username" (the hint managers key on; "email" maps to
// the emailAddress hint) and "password", iOS gets textContentType. The app is
// tied to the server's domain by /.well-known/assetlinks.json (Android) and
// apple-app-site-association (iOS).
export default function SignInScreen() {
	const t = useTranslations("mobile.signIn");
	const p = useTranslations("protection");
	const { space } = useTheme();
	const router = useRouter();
	const { password: recovered, step: opened } = useLocalSearchParams<{
		password?: string;
		/** `code`: a recovery signed in with the new password, and two-factor is on. */
		step?: string;
	}>();
	const recoveredWords = passwordWordsOf(recovered);
	const { connection, disconnect } = useServerConnection();
	const { state, signIn, verifyCode } = useSession();
	const [step, setStep] = useState<Step>(
		opened === "code" ? "code" : "password",
	);
	const [failure, setFailure] = useState<AuthFailure | null>(null);
	// This screen stays open under Forgot password, which only changes what it
	// was opened with.
	const [seen, setSeen] = useState(opened);
	if (seen !== opened) {
		setSeen(opened);
		if (opened === "code") {
			setStep("code");
			setFailure(null);
		}
	}
	const [email, setEmail] = useState("");
	const [password, setPassword] = useState("");
	const [code, setCode] = useState("");
	const [busy, setBusy] = useState(false);

	const expired = state.status === "signedOut" && state.expired;
	const host =
		connection.status === "connected" ? new URL(connection.baseUrl).host : "";

	async function submit() {
		if (busy) return;
		setBusy(true);
		setFailure(null);
		try {
			const result =
				step === "password"
					? await signIn(email.trim(), password)
					: await verifyCode(code);
			if (result.status === "twoFactor") setStep("code");
			else if (result.status === "error") setFailure(result.reason);
		} catch {
			setFailure("unknown");
		} finally {
			setBusy(false);
		}
	}

	return (
		<>
			<Stack.Screen
				options={{
					headerShown: true,
					headerLargeTitle: LARGE_TITLE,
					headerShadowVisible: false,
					...HEADER_TITLE_FACE,
					title: t("title"),
				}}
			/>
			<Screen>
				<Text accessibilityLiveRegion="polite" tone="fg2">
					{recoveredWords
						? // The code comes after the sign-in with it, so that is done.
							p(step === "code" ? "recover.changed" : recoveredWords)
						: expired
							? t("expired")
							: t("intro", { host })}
				</Text>
				{step === "password" ? (
					<View style={{ gap: space[3] }}>
						<TextField
							autoComplete="username"
							disabled={busy}
							inputMode="email"
							invalid={!!failure}
							keyboardType="email-address"
							label={t("email")}
							onChangeText={(text) => {
								setEmail(text);
								// What the server said was about the other address.
								setFailure(null);
							}}
							returnKeyType="next"
							testID={TEST_IDS.signIn.email}
							textContentType="username"
							value={email}
						/>
						<TextField
							autoComplete="current-password"
							disabled={busy}
							invalid={!!failure}
							label={t("password")}
							onChangeText={setPassword}
							onSubmitEditing={submit}
							returnKeyType="go"
							secure
							testID={TEST_IDS.signIn.password}
							textContentType="password"
							value={password}
						/>
					</View>
				) : (
					<View style={{ gap: space[2] }}>
						<TextField
							autoComplete={
								Platform.OS === "android" ? "2fa-app-otp" : "one-time-code"
							}
							disabled={busy}
							inputMode="numeric"
							invalid={!!failure}
							label={t("code")}
							onChangeText={setCode}
							onSubmitEditing={submit}
							returnKeyType="go"
							secret
							textContentType="oneTimeCode"
							value={code}
						/>
						<Text tone="fg2" variant="small">
							{t("codeHint")}
						</Text>
					</View>
				)}
				{failure === "notMoved" ? (
					<NotReadyNotice />
				) : failure ? (
					<Text
						accessibilityLiveRegion="polite"
						accessibilityRole="alert"
						tone="danger"
						variant="small"
					>
						{t(`error.${failure}`)}
					</Text>
				) : null}
				<Button
					busy={busy}
					disabled={busy}
					label={
						busy ? t("signingIn") : t(step === "code" ? "verify" : "submit")
					}
					onPress={submit}
					testID={TEST_IDS.signIn.submit}
				/>
				{step === "password" ? (
					<Button
						disabled={busy}
						label={t("forgot")}
						onPress={() =>
							router.push({
								pathname: "/forgot-password",
								params: { email: email.trim() },
							})
						}
						variant="text"
					/>
				) : null}
				{/* Not beside the notice that says to stay off the server's page. */}
				{step === "password" &&
				failure !== "notMoved" &&
				connection.status === "connected" ? (
					<Button
						disabled={busy}
						label={t("createAccount")}
						onPress={() => void openWebPage(connection.baseUrl, "/signup")}
						variant="text"
					/>
				) : null}
				<Button
					disabled={busy}
					label={t("changeServer")}
					onPress={disconnect}
					variant="text"
				/>
			</Screen>
		</>
	);
}
