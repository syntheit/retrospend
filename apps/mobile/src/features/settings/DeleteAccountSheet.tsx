import type { RetrospendClient } from "@retrospend/api-client";
import { useEffect, useRef, useState } from "react";
import { ScrollView, View } from "react-native";
import { useTranslations } from "use-intl";
import { deleteFailureOf } from "@/auth/errors";
import { useSession } from "@/auth/session";
import {
	forgetKeyed,
	keysLookup,
	resolveSignInSecret,
} from "@/auth/sign-in-secret";
import { newClientId } from "@/data/ids";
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
 * from the server's text. An account with protection keys sends its sign-in secret (Argon2id, a moment of busy), not
 * the typed password.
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
	const email = state.status === "signedIn" ? (state.me?.email ?? null) : null;
	const { space } = useTheme();
	const body = useSheetBodySize({ footer: true });
	const [what, setWhat] = useState<Consequences | null>(null);
	const [loadFailed, setLoadFailed] = useState(false);
	const [password, setPassword] = useState("");
	const [busy, setBusy] = useState(false);
	const [refusal, setRefusal] = useState<string | null>(null);
	const key = useRef(newClientId());

	// Each opening reads what deleting would change, and starts with no
	// password; closing drops the typed one, so none waits in a closed sheet.
	useEffect(() => {
		if (!visible) {
			setPassword("");
			setRefusal(null);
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
		// Without the profile there is no email to key the check on: send nothing.
		if (!baseUrl || !email) {
			setRefusal(t("error"));
			return;
		}
		setBusy(true);
		try {
			const secret = await resolveSignInSecret({
				baseUrl,
				email,
				password,
				lookup: keysLookup(api),
			});
			if (!secret.ok) {
				setRefusal(
					secret.reason === "protectionRefused" ||
						secret.reason === "keysMissing"
						? t("protectionRefused")
						: t("error"),
				);
				return;
			}
			// The server ends every session; what is left is clearing the phone's own.
			const gone = await deleteAccount(async () => {
				await api.account.delete(
					{ password: secret.secret },
					{ context: { idempotencyKey: key.current } },
				);
				// The account is gone: a new one with this email starts keyless.
				await forgetKeyed(baseUrl, email).catch(() => undefined);
				onClose();
			});
			if (!gone) showAlert(t("title"), ta("signOutUnfinished"));
		} catch (error) {
			const failure = deleteFailureOf(error);
			setRefusal(
				failure === "onlyAdmin"
					? t("onlyAdmin")
					: failure === "rateLimited"
						? ts("rateLimited")
						: failure === "network"
							? ts("network")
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
				{refusal ? (
					<Text accessibilityRole="alert" tone="danger">
						{refusal}
					</Text>
				) : null}
			</ScrollView>
		</Sheet>
	);
}
