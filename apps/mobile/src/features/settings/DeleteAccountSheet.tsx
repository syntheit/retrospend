import type { RetrospendClient } from "@retrospend/api-client";
import { useEffect, useRef, useState } from "react";
import { ScrollView, View } from "react-native";
import { useTranslations } from "use-intl";
import { forgetAccount } from "@/auth/device-records";
import { deleteFailureOf } from "@/auth/errors";
import { useSession } from "@/auth/session";
import { resolveSessionSecret } from "@/auth/session-secret";
import { newClientId } from "@/data/ids";
import { NotReadyNotice } from "@/features/protection/NotReadyNotice";
import { useTheme } from "@/theme";
import { showAlert } from "@/ui/alert";
import { Button } from "@/ui/Button";
import { Sheet, useSheetBodySize } from "@/ui/Sheet";
import { Text } from "@/ui/Text";
import { TextField } from "@/ui/TextField";
import { projectLines } from "./deleteLines";

type Consequences = Awaited<
	ReturnType<RetrospendClient["account"]["deletionPreview"]>
>;

/**
 * Deleting your account for good. The sheet first says what it changes for
 * other people (projects handed over or deleted, payments and shares settled
 * on your way out: the server's own read), then asks for the password, every
 * time. There is no undo, so the sheet says so. A refusal is worded from its
 * status and code (the last admin, a wrong password, too many tries), never
 * from the server's text. What proves the password is the secret derived from
 * it (Argon2id, a moment of busy), never the typed password.
 */
export function DeleteAccountSheet({
	visible,
	onClose,
}: {
	visible: boolean;
	onClose: () => void;
}) {
	const t = useTranslations("mobile.settings.delete");
	const tc = useTranslations("mobile.common");
	const ts = useTranslations("mobile.signIn.error");
	const ta = useTranslations("mobile.account");
	const { api, baseUrl, state, deleteAccount } = useSession();
	const me = state.status === "signedIn" ? state.me : null;
	const { space } = useTheme();
	const body = useSheetBodySize({ footer: true });
	const [what, setWhat] = useState<Consequences | null>(null);
	const [loadFailed, setLoadFailed] = useState(false);
	const [password, setPassword] = useState("");
	const [busy, setBusy] = useState(false);
	const [refusal, setRefusal] = useState<string | null>(null);
	const [notReady, setNotReady] = useState(false);
	const key = useRef(newClientId());

	// Each opening reads what deleting would change, and starts with no
	// password; closing drops the typed one, so none waits in a closed sheet.
	useEffect(() => {
		if (!visible) {
			setPassword("");
			setRefusal(null);
			setNotReady(false);
			return;
		}
		if (!api) return;
		let cancelled = false;
		setWhat(null);
		setLoadFailed(false);
		setPassword("");
		setRefusal(null);
		key.current = newClientId();
		api.account
			.deletionPreview()
			.then((read) => !cancelled && setWhat(read))
			.catch(() => !cancelled && setLoadFailed(true));
		return () => {
			cancelled = true;
		};
	}, [visible, api]);

	async function remove() {
		if (!api || busy || password === "") return;
		setRefusal(null);
		setNotReady(false);
		// Without the profile nobody can say whose password it is: send nothing.
		if (!baseUrl || !me) {
			setRefusal(t("error"));
			return;
		}
		setBusy(true);
		try {
			const secret = await resolveSessionSecret({
				api,
				baseUrl,
				userId: me.id,
				password,
			});
			if (!secret.ok) {
				const { reason } = secret;
				if (reason === "notMoved") setNotReady(true);
				else setRefusal(reason === "unknown" ? t("error") : ts(reason));
				return;
			}
			// Only its clear yes takes the account off this phone too.
			const out = await deleteAccount(async () => {
				await api.account.delete(
					{ password: secret.secret },
					{ context: { idempotencyKey: key.current } },
				);
				// The account is gone: a new one with this email starts keyless.
				await forgetAccount({
					baseUrl,
					userId: me.id,
					email: me.email,
				}).catch(() => undefined);
				onClose();
			});
			if (out === "left") showAlert(t("title"), ta("signOutUnfinished"));
		} catch (error) {
			const failure = deleteFailureOf(error);
			setRefusal(
				failure === "onlyAdmin"
					? t("onlyAdmin")
					: failure === "rateLimited"
						? ts("rateLimited")
						: failure === "notKnown"
							? t("notKnown")
							: t("error"),
			);
		} finally {
			setBusy(false);
		}
	}

	const line = (text: string) => <Text key={text}>{text}</Text>;
	const lines = what
		? [
				...projectLines(what, t),
				...(what.settlementsToAutoConfirm > 0
					? [t("confirm", { count: what.settlementsToAutoConfirm })]
					: []),
				...(what.settlementsToCancel > 0
					? [t("cancel", { count: what.settlementsToCancel })]
					: []),
				...(what.verificationsToAutoAccept > 0
					? [t("accept", { count: what.verificationsToAutoAccept })]
					: []),
				...(what.sharedTransactionsToAnonymize > 0
					? [t("anonymize", { count: what.sharedTransactionsToAnonymize })]
					: []),
			]
		: [];

	return (
		<Sheet
			detents={["large"]}
			footer={
				<>
					<Button label={tc("cancel")} onPress={onClose} variant="text" />
					<Button
						busy={busy}
						disabled={busy || password === "" || what === null}
						label={busy ? t("deleting") : t("delete")}
						onPress={remove}
						variant="danger"
					/>
				</>
			}
			footerApart
			onClose={onClose}
			title={t("title")}
			visible={visible}
		>
			<ScrollView
				contentContainerStyle={{ gap: space[4], paddingBottom: space[4] }}
				keyboardShouldPersistTaps="handled"
				style={{ height: body.height }}
			>
				<Text tone="fg2">{t("permanent")}</Text>
				{loadFailed ? (
					<Text tone="attention">{t("loadError")}</Text>
				) : what === null ? (
					<Text tone="fg2">{t("checking")}</Text>
				) : (
					<View style={{ gap: space[2] }}>
						<Text
							accessibilityRole="header"
							tone="fg2"
							variant="small"
							weight="semibold"
						>
							{t("changes")}
						</Text>
						{lines.length === 0 ? line(t("nothing")) : lines.map(line)}
					</View>
				)}
				<TextField
					autoComplete="current-password"
					label={t("password")}
					onChangeText={setPassword}
					secure
					value={password}
				/>
				{notReady ? <NotReadyNotice /> : null}
				{refusal ? (
					<Text accessibilityRole="alert" tone="danger">
						{refusal}
					</Text>
				) : null}
			</ScrollView>
		</Sheet>
	);
}
