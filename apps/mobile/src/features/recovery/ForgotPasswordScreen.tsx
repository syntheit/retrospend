import { readResetCode } from "@retrospend/crypto";
import {
	KeyFlowError,
	type RecoveryCallbacks,
	type RecoveryLink,
} from "@retrospend/crypto/client";
import { Stack, useRouter } from "expo-router";
import { useMemo, useState } from "react";
import { Platform, View } from "react-native";
import { useTranslations } from "use-intl";
import { publicAuthApi, publicPlatformApi } from "@/auth/public-api";
import {
	type CodeFailure,
	checkRecoveryLink,
	phoneRecoveryCallbacks,
	redeemResetCode,
	requestResetCode,
} from "@/auth/recovery";
import { useServerConnection } from "@/auth/server-connection";
import { useSession } from "@/auth/session";
import { useSendsEmail } from "@/features/settings/protection/useSendsEmail";
import { openWebPage } from "@/features/settings/webPages";
import { LARGE_TITLE } from "@/layout/pushedHeader";
import { useTheme } from "@/theme";
import { Button } from "@/ui/Button";
import { Note } from "@/ui/Note";
import { Screen } from "@/ui/Screen";
import { Text } from "@/ui/Text";
import { TextAction } from "@/ui/TextAction";
import { TextField } from "@/ui/TextField";
import { useToast } from "@/ui/Toast";
import { StepError } from "../settings/protection/EnableSteps";
import { RecoverPages } from "./RecoverPages";

type Step = "email" | "code" | "key";

/** The words of a failure to ask for or swap a code, from the catalog. */
type Failure = CodeFailure | "expired";

/**
 * Forgot password on the phone: ask for the code the reset email carries, type
 * it, then the recovery key and a new password (RecoverPages), and in. The
 * sign-in at the end is the ordinary one, with two-factor where it is on.
 * Every answer to the request is alike, so nothing on the screen says whether
 * an account exists. The code only swaps for a recovery token: it never
 * resets a password, so the plain reset (protection off) is the web's page.
 */
export function ForgotPasswordScreen({
	initialEmail,
}: {
	initialEmail: string;
}) {
	const t = useTranslations("mobile.recovery");
	const tc = useTranslations("mobile.common");
	const ts = useTranslations("mobile.signIn");
	const p = useTranslations("protection");
	const { space } = useTheme();
	const router = useRouter();
	const toast = useToast();
	const { connection } = useServerConnection();
	const { state, endSession, signIn } = useSession();
	const baseUrl = connection.status === "connected" ? connection.baseUrl : null;
	const api = useMemo(
		() => (baseUrl ? publicAuthApi(baseUrl) : null),
		[baseUrl],
	);

	const platform = useMemo(
		() => (baseUrl ? publicPlatformApi(baseUrl) : null),
		[baseUrl],
	);
	// No code can arrive from a server that sends no email: say so instead of
	// promising one.
	const noEmail = useSendsEmail(platform) === "no";

	const [step, setStep] = useState<Step>("email");
	const [email, setEmail] = useState(initialEmail);
	const [code, setCode] = useState("");
	const [busy, setBusy] = useState(false);
	const [failure, setFailure] = useState<Failure | null>(null);
	const [token, setToken] = useState<string | null>(null);
	const [link, setLink] = useState<RecoveryLink | null>(null);
	const [isEntering, setEntering] = useState(false);

	// One set of callbacks for the sheet's life: it remembers the handles it made.
	const callbacks = useMemo<RecoveryCallbacks | null>(
		() => (api && token ? phoneRecoveryCallbacks(api, token) : null),
		[api, token],
	);

	const words = (reason: Failure) => {
		switch (reason) {
			case "network":
				return ts("error.network");
			case "failed":
				return p("errors.failed");
			case "expired":
				return t("expired");
			default:
				return t(`errors.${reason}`);
		}
	};

	async function send() {
		if (!api || busy || noEmail) return;
		setBusy(true);
		setFailure(null);
		const sent = await requestResetCode(api, email);
		setBusy(false);
		if (sent.ok) {
			setCode("");
			setStep("code");
		} else setFailure(sent.reason);
	}

	async function redeem() {
		if (!api || busy) return;
		// A token already swapped is kept: when only its check failed, Continue
		// asks the check again and never sends the spent code a second time.
		let current = token;
		if (current === null) {
			// Text that cannot be a code is refused here, so it spends no try.
			if (readResetCode(code) === null) return setFailure("typo");
			setBusy(true);
			setFailure(null);
			const swapped = await redeemResetCode(api, email, code);
			if (!swapped.ok) {
				setBusy(false);
				return setFailure(swapped.reason);
			}
			current = swapped.value;
			setToken(current);
		} else {
			setBusy(true);
			setFailure(null);
		}
		try {
			const found = await checkRecoveryLink(api, current);
			setBusy(false);
			if (found === "invalid") {
				// The server does not know it any more: a new code is needed.
				setToken(null);
				return setFailure("expired");
			}
			setLink(found);
			setCode("");
			setStep("key");
		} catch (error) {
			setBusy(false);
			const reason = error instanceof KeyFlowError ? error.code : "failed";
			setFailure(
				reason === "rateLimited"
					? "tooMany"
					: reason === "unavailable"
						? "network"
						: "failed",
			);
		}
	}

	/** The new password opens the account like any other time. Whatever comes of it, the person is told where they are. */
	async function enter(result: "set" | "linkSpent", password: string) {
		setEntering(true);
		// Opened from the unlock screen: the new password ended this phone's
		// session on the server, so the phone's own goes first.
		if (state.status === "signedIn") await endSession().catch(() => undefined);
		const entered = await signIn(email.trim(), password).catch(() => null);
		if (entered?.status === "signedIn")
			return toast.show({ message: p("recover.changed") });
		// Said on the sign-in screen itself, for as long as it is needed there.
		const step = entered?.status === "twoFactor" ? { step: "code" } : {};
		router.dismissTo({
			pathname: "/sign-in",
			params: { password: result, ...step },
		});
	}

	// A link may lead to no recovery key (keys made before the proof existed).
	const hasKey = link?.keys === "recovery";
	const toEmail = () => {
		setFailure(null);
		setToken(null);
		setStep("email");
	};
	// Only where nothing is sealed yet: the web's page, which removes the keys.
	const plainReset =
		link && !link.protectionOn ? (
			<View style={{ alignItems: "flex-start", marginStart: -space[2] }}>
				<TextAction
					label={p("recover.choose.reset")}
					link
					onPress={() =>
						baseUrl
							? void openWebPage(baseUrl, "/auth/forgot-password")
							: undefined
					}
				/>
				<View style={{ marginStart: space[2] }}>
					<Text tone="fg3" variant="small">
						{p("recover.choose.resetMeta")}
					</Text>
				</View>
			</View>
		) : null;

	return (
		<Screen>
			{/* The pages after the code have titles of their own. */}
			{step === "key" && hasKey ? null : (
				<Stack.Screen
					options={{ title: t("title"), headerLargeTitle: LARGE_TITLE }}
				/>
			)}
			{step === "email" ? (
				<View style={{ gap: space[4] }}>
					{noEmail ? (
						<Note tone="attention">{t("errors.cannotSend")}</Note>
					) : (
						<Text tone="fg2">{t("emailBody")}</Text>
					)}
					<TextField
						autoComplete="email"
						disabled={busy}
						inputMode="email"
						invalid={failure !== null}
						keyboardType="email-address"
						label={ts("email")}
						onChangeText={(text) => {
							setEmail(text);
							setFailure(null);
						}}
						onSubmitEditing={send}
						returnKeyType="go"
						textContentType="emailAddress"
						value={email}
					/>
					<StepError text={failure ? words(failure) : null} />
					<Button
						busy={busy}
						disabled={busy || noEmail || !email.includes("@")}
						label={busy ? t("sending") : t("sendCode")}
						onPress={send}
					/>
				</View>
			) : null}
			{step === "code" ? (
				<View style={{ gap: space[4] }}>
					<Text tone="fg2">{t("codeBody")}</Text>
					<TextField
						autoCapitalize="characters"
						autoComplete={
							Platform.OS === "android" ? "sms-otp" : "one-time-code"
						}
						disabled={busy}
						invalid={failure !== null}
						label={t("code")}
						onChangeText={(text) => {
							setCode(text);
							setFailure(null);
							// A changed code is a new attempt: the token of the earlier
							// one is not reused for it.
							setToken(null);
						}}
						onSubmitEditing={redeem}
						returnKeyType="go"
						secret
						textContentType="oneTimeCode"
						value={code}
					/>
					<StepError text={failure ? words(failure) : null} />
					<Button
						busy={busy}
						disabled={busy || code.trim() === ""}
						label={busy ? t("checking") : p("recover.continue")}
						onPress={redeem}
					/>
					<Button
						disabled={busy}
						label={tc("back")}
						onPress={toEmail}
						variant="text"
					/>
				</View>
			) : null}
			{step === "key" && isEntering ? (
				<Text accessibilityLiveRegion="polite" tone="fg2">
					{ts("signingIn")}
				</Text>
			) : null}
			{step === "key" && !isEntering && callbacks && hasKey ? (
				<RecoverPages
					begin={callbacks.begin}
					finish={callbacks.finish}
					onBack={toEmail}
					onDone={(result, password) => void enter(result, password)}
					otherWay={plainReset}
				/>
			) : null}
			{step === "key" && !hasKey ? (
				<View style={{ gap: space[4] }}>
					<Text>{p("recover.errors.unavailable")}</Text>
					{plainReset}
					<Button label={tc("back")} onPress={toEmail} variant="text" />
				</View>
			) : null}
		</Screen>
	);
}
