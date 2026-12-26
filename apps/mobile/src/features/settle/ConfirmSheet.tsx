import { shortPersonName } from "@retrospend/domain/person-name";
import { useEffect, useRef, useState } from "react";
import { ScrollView, View } from "react-native";
import { useTranslations } from "use-intl";
import { useSession } from "@/auth/session";
import { newClientId } from "@/data/ids";
import type { PersonIdentity } from "@/features/people/source";
import { useMoneyText } from "@/features/read/useMoneyText";
import { type Failed, failureOf, useFailureText } from "@/lib/failure";
import { useAskAgain } from "@/lib/useAskAgain";
import { useTheme } from "@/theme";
import { Button } from "@/ui/Button";
import { Sheet, useSheetBodySize } from "@/ui/Sheet";
import { Text } from "@/ui/Text";
import { useToast } from "@/ui/Toast";
import { PreviewList } from "./PreviewList";
import type { PaymentPreview } from "./plan";

/**
 * Confirming a payment someone says they made to you: what it changes and
 * what it does not (the server's dry run of the confirm), then Confirm, then
 * a toast that undoes it. The amount and date are the payer's, as sent.
 */
export function ConfirmSheet({
	person,
	payment,
	visible,
	onClose,
	onDone,
}: {
	person: PersonIdentity;
	payment: { id: string; amount: { minor: number; currency: string } };
	visible: boolean;
	onClose: () => void;
	onDone: () => void;
}) {
	const t = useTranslations("mobile.settle");
	const tc = useTranslations("mobile.common");
	const say = useFailureText();
	const { api } = useSession();
	const toast = useToast();
	const money = useMoneyText();
	const { space } = useTheme();
	const body = useSheetBodySize();
	const [preview, setPreview] = useState<PaymentPreview | null>(null);
	const [failed, setFailed] = useState<Failed>(false);
	const [confirmFailed, setConfirmFailed] = useState<Failed>(false);
	const [busy, setBusy] = useState(false);
	const key = useRef(newClientId());
	const first = shortPersonName(person.name);

	const asked = useAskAgain(
		visible && failed === "busy",
		undefined,
		visible && payment.id,
	);
	// biome-ignore lint/correctness/useExhaustiveDependencies: `asked` asks again
	useEffect(() => {
		if (!visible || !api) return;
		let cancelled = false;
		key.current = newClientId();
		setPreview(null);
		setFailed(false);
		setConfirmFailed(false);
		api.payments
			.previewConfirm({ id: payment.id })
			.then((result) => !cancelled && setPreview(result))
			.catch((error) => !cancelled && setFailed(failureOf(error)));
		return () => {
			cancelled = true;
		};
	}, [visible, api, payment.id, asked]);

	async function confirm() {
		if (!api || busy) return;
		setBusy(true);
		setConfirmFailed(false);
		try {
			const result = await api.payments.confirm(
				{ id: payment.id },
				{ context: { idempotencyKey: key.current } },
			);
			onClose();
			onDone();
			toast.show({
				message: t("confirmed"),
				undo: {
					label: tc("undo"),
					onUndo: async () => {
						try {
							await api.payments.undo(
								{ token: result.undo },
								{ context: { idempotencyKey: newClientId() } },
							);
							toast.show({ message: t("confirmUndone") });
							onDone();
							return false;
						} catch (error) {
							const failed = failureOf(error);
							toast.show({ message: say(failed, t("undoError")) });
							return failed;
						}
					},
				},
			});
		} catch (error) {
			setConfirmFailed(failureOf(error));
		} finally {
			setBusy(false);
		}
	}

	return (
		<Sheet
			detents={["large"]}
			footer={
				<Button
					busy={busy}
					disabled={!preview || busy}
					label={busy ? t("recording") : t("confirm")}
					onPress={confirm}
				/>
			}
			onClose={onClose}
			title={t("confirmTitle", { name: first })}
			visible={visible}
		>
			<View style={{ ...body }}>
				<ScrollView
					contentContainerStyle={{ gap: space[4], paddingBottom: space[4] }}
				>
					<Text tabular variant="title">
						{money(payment.amount)}
					</Text>
					{preview ? (
						<PreviewList name={first} preview={preview} />
					) : (
						<Text tone="fg2">
							{failed ? say(failed, t("previewError")) : t("checking")}
						</Text>
					)}
					{confirmFailed ? (
						<Text tone="attention">
							{say(confirmFailed, t("confirmError"))}
						</Text>
					) : null}
				</ScrollView>
			</View>
		</Sheet>
	);
}
