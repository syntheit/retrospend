import { readResetCode } from "@retrospend/crypto";
import {
	KeyFlowError,
	type RecoveryCallbacks,
	type RecoveryLink,
} from "@retrospend/crypto/client";
import { useRouter } from "expo-router";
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
import { useTheme } from "@/theme";
import { Button } from "@/ui/Button";
import { ListGroup, ListRow } from "@/ui/List";
import { Note } from "@/ui/Note";
import { Screen } from "@/ui/Screen";
import { Text } from "@/ui/Text";
import { TextAction } from "@/ui/TextAction";
import { TextField } from "@/ui/TextField";
import { useToast } from "@/ui/Toast";
import { StepError } from "../settings/protection/EnableSteps";
import { PASSWORD_WORDS } from "./passwordWords";
import { RecoverSheet } from "./RecoverSheet";

type Step = "email" | "code" | "choices";

/** The words of a failure to ask for or swap a code, from the catalog. */
type Failure = CodeFailure | "expired";

/**
 * Forgot password on the phone: ask for the code the reset email carries, type
 * it, then choose how to get back in (X1) and use the recovery key (R3, R4).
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
	const { size, space } = useTheme();
	const router = useRouter();
	const toast = useToast();
	const { connection } = useServerConnection();
	const { state, endSession } = useSession();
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
	const [sheet, setSheet] = useState(false);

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
			setStep("choices");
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

	function done(result: "set" | "linkSpent") {
		// Opened from the unlock screen: the new password ended this phone's
		// session on the server, so the phone's own goes and sign-in shows.
		if (state.status === "signedIn") {
			toast.show({ message: p(PASSWORD_WORDS[result]) });
			return void endSession();
		}
		// Said on the sign-in screen itself, for as long as it is needed there.
		router.dismissTo({ pathname: "/sign-in", params: { password: result } });
	}

	// A link that leads to no recovery key (made before the proof existed)
	// offers none: the control stays, disabled, with its reason.
	const hasKey = link?.keys === "recovery";
	const protectionOn = link?.protectionOn ?? false;

	return (
		<Screen>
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
						onPress={() => {
							setFailure(null);
							setToken(null);
							setStep("email");
						}}
						variant="text"
					/>
				</View>
			) : null}
			{step === "choices" ? (
				<View style={{ gap: space[4] }}>
					<Text variant="section">
						{p(`recover.choose.${protectionOn ? "titleOn" : "titleOff"}`)}
					</Text>
					<Text tone="fg2">
						{p(`recover.choose.${protectionOn ? "bodyOn" : "bodyOff"}`)}
					</Text>
					{/* The page keeps the gutter already, so the group gives its own up. */}
					<View style={{ marginHorizontal: -size.gutter.phone }}>
						<ListGroup>
							<ListRow
								end={
									<Button
										disabled={!hasKey}
										label={p("recover.choose.useKey")}
										onPress={() => setSheet(true)}
										size="small"
										variant="outlined"
									/>
								}
								sub={hasKey ? undefined : p("recover.errors.unavailable")}
								title={p("methods.key")}
							/>
							<ListRow
								end={
									<Text tone="fg3" variant="small">
										{p("methods.reason")}
									</Text>
								}
								title={p("methods.device")}
							/>
							{protectionOn ? (
								<ListRow
									end={
										<TextAction
											disabled
											label={p("recover.choose.resetAccount")}
											onPress={() => undefined}
											tone="danger"
										/>
									}
									sub={p("methods.reason")}
									title={p("recover.choose.nothingWorks")}
								/>
							) : (
								<ListRow
									end={
										<TextAction
											label={p("recover.choose.reset")}
											link
											onPress={() =>
												baseUrl
													? void openWebPage(baseUrl, "/auth/forgot-password")
													: undefined
											}
											tone="danger"
										/>
									}
									sub={p("recover.choose.resetMeta")}
									title={p("recover.choose.nothingWorks")}
								/>
							)}
						</ListGroup>
					</View>
				</View>
			) : null}
			{callbacks ? (
				<RecoverSheet
					begin={callbacks.begin}
					finish={callbacks.finish}
					onClose={() => setSheet(false)}
					onDone={(result) => {
						setSheet(false);
						done(result);
					}}
					visible={sheet}
				/>
			) : null}
		</Screen>
	);
}
