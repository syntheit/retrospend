import { passwordReady } from "@retrospend/api-contract";
import { useEffect, useRef, useState } from "react";
import { ScrollView } from "react-native";
import { useTranslations } from "use-intl";
import { preloginLookup } from "@/auth/prelogin-lookup";
import { useSession } from "@/auth/session";
import {
	isKeyedAccount,
	keysLookup,
	newPasswordText,
	type RotateFailure,
	resolveSignInSecret,
	rotatePassword,
} from "@/auth/sign-in-secret";
import { newClientId } from "@/data/ids";
import { NotReadyNotice } from "@/features/protection/NotReadyNotice";
import { keyHolderFor } from "@/protection/key-holder";
import { useTheme } from "@/theme";
import { Button } from "@/ui/Button";
import { Sheet } from "@/ui/Sheet";
import { Text } from "@/ui/Text";
import { TextField } from "@/ui/TextField";
import { useToast } from "@/ui/Toast";
import { PasswordRules } from "./PasswordRules";

/** The status of a refused change, read from the server's problem. */
function statusOf(error: unknown): number | null {
	const status = (error as { status?: unknown } | null)?.status;
	return typeof status === "number" ? status : null;
}

/** The stable problem code of a refused change (an account with protection keys). */
function codeOf(error: unknown): string | null {
	const code = (error as { code?: unknown } | null)?.code;
	return typeof code === "string" ? code : null;
}

/** The sheet's words for a refused rotation. */
function rotateRefusal(
	reason: RotateFailure,
): "wrong" | "tooMany" | "keysMissing" | "protected" | "weak" | "error" {
	return reason === "wrongPassword"
		? "wrong"
		: reason === "rateLimited"
			? "tooMany"
			: reason === "keysMissing"
				? "keysMissing"
				: reason === "unavailable"
					? "protected"
					: reason === "weakPassword"
						? "weak"
						: "error";
}

/**
 * Change password: the current one, the new one with its rules as checks,
 * and the new one again. The server checks the current password every time
 * and signs out the other devices; this phone stays signed in. Neither
 * password is sent: the current one goes as its derived secret, the new one as
 * its credential text, and an account with protection keys changes it on this
 * phone (derive, rewrap, check, send). Nothing typed stays in a closed sheet.
 */
export function PasswordSheet({
	visible,
	onClose,
}: {
	visible: boolean;
	onClose: () => void;
}) {
	const t = useTranslations("mobile.settings.security.password");
	const tSignIn = useTranslations("mobile.signIn.error");
	const { api, baseUrl, state } = useSession();
	const email = state.status === "signedIn" ? (state.me?.email ?? null) : null;
	const userId = state.status === "signedIn" ? (state.me?.id ?? null) : null;
	const toast = useToast();
	const { space } = useTheme();
	const [current, setCurrent] = useState("");
	const [next, setNext] = useState("");
	const [confirm, setConfirm] = useState("");
	const [busy, setBusy] = useState(false);
	const [refusal, setRefusal] = useState<string | null>(null);
	const [notReady, setNotReady] = useState(false);
	// Which rules to show. Until it is known the shorter ones stand, and the
	// rotation still refuses a password that is too short for it.
	const [keyed, setKeyed] = useState(false);
	const key = useRef(newClientId());

	// biome-ignore lint/correctness/useExhaustiveDependencies: `visible` is the trigger
	useEffect(() => {
		setCurrent("");
		setNext("");
		setConfirm("");
		setRefusal(null);
		setNotReady(false);
		key.current = newClientId();
		if (!visible || !api || !baseUrl || !email || !userId) return;
		let cancelled = false;
		void isKeyedAccount({
			baseUrl,
			email,
			userId,
			lookup: keysLookup(api),
		}).then((is) => {
			if (!cancelled) setKeyed(is === true);
		});
		return () => {
			cancelled = true;
		};
	}, [visible]);

	const ready = passwordReady({ current, next, confirm, keyed });

	async function submit() {
		if (!api || busy || !ready) return;
		setBusy(true);
		setRefusal(null);
		setNotReady(false);
		try {
			if (!baseUrl || !email || !userId) {
				setRefusal(t("error"));
				return;
			}
			const hasKeys = await isKeyedAccount({
				baseUrl,
				email,
				userId,
				lookup: keysLookup(api),
			});
			if (hasKeys === null) {
				setRefusal(t("error"));
				return;
			}
			if (hasKeys) {
				// The keys stay the same: only an empty holder is filled, since
				// that costs another counted password try.
				const holder = keyHolderFor({ baseUrl, userId });
				const done = await rotatePassword({
					api: api.protection,
					baseUrl,
					email,
					userId,
					current,
					next,
					lookup: keysLookup(api),
					newKey: newClientId,
					...(holder.status() !== "ready" && { adopt: holder.adopt }),
				});
				if (!done.ok) {
					setRefusal(t(rotateRefusal(done.reason)));
					return;
				}
				onClose();
				toast.show({ message: t("changed") });
				return;
			}
			const proof = await resolveSignInSecret({
				baseUrl,
				email,
				password: current,
				prelogin: preloginLookup(baseUrl, email),
			});
			if (!proof.ok) {
				const { reason } = proof;
				if (reason === "notMoved") setNotReady(true);
				else setRefusal(reason === "unknown" ? t("error") : tSignIn(reason));
				return;
			}
			const made = await newPasswordText(next);
			if (!made.ok) {
				setRefusal(t(made.reason === "weakPassword" ? "weak" : "error"));
				return;
			}
			await api.account.changePassword(
				{ currentPassword: proof.secret, newPassword: made.text },
				{ context: { idempotencyKey: key.current } },
			);
			onClose();
			toast.show({ message: t("changed") });
		} catch (error) {
			const status = statusOf(error);
			setRefusal(
				codeOf(error) === "protected_password"
					? t("protected")
					: status === 429
						? t("tooMany")
						: status === 400
							? t("wrong")
							: t("error"),
			);
			// A refused try used its key; the next try is a new request.
			key.current = newClientId();
		} finally {
			setBusy(false);
		}
	}

	return (
		<Sheet
			detents={["large"]}
			onClose={onClose}
			title={t("title")}
			visible={visible}
		>
			<ScrollView
				contentContainerStyle={{ gap: space[4], paddingBottom: space[4] }}
				keyboardShouldPersistTaps="handled"
			>
				<TextField
					autoComplete="current-password"
					label={t("current")}
					onChangeText={setCurrent}
					secure
					value={current}
				/>
				<TextField
					autoComplete="new-password"
					label={t("new")}
					onChangeText={setNext}
					secure
					value={next}
				/>
				<PasswordRules keyed={keyed} value={next} />
				<TextField
					autoComplete="new-password"
					invalid={confirm !== "" && confirm !== next}
					label={t("confirm")}
					onChangeText={setConfirm}
					secure
					value={confirm}
				/>
				{confirm !== "" && confirm !== next ? (
					<Text accessibilityRole="alert" tone="danger" variant="small">
						{t("mismatch")}
					</Text>
				) : null}
				{notReady ? <NotReadyNotice /> : null}
				{refusal ? (
					<Text accessibilityRole="alert" tone="danger">
						{refusal}
					</Text>
				) : null}
				<Button
					busy={busy}
					disabled={busy || !ready}
					label={busy ? t("saving") : t("submit")}
					onPress={submit}
					variant="filled"
				/>
			</ScrollView>
		</Sheet>
	);
}
