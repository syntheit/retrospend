import { useState } from "react";
import { useTranslations } from "use-intl";
import { useSession } from "@/auth/session";
import { announceEntryChange } from "@/features/entry/events";
import { TextAction } from "@/ui/TextAction";
import { useToast } from "@/ui/Toast";
import { type Account, fetchAccount } from "./source";
import { UpdateBalanceSheet } from "./UpdateBalanceSheet";
import { useCurrencyInfo } from "./useCurrencyInfo";

/** Update balance for an account known by its id alone: it is read when asked for, so the sheet starts from what it holds now. */
export function UpdateBalanceAction({
	account,
	disabled,
}: {
	account: { id: string; name: string };
	disabled: boolean;
}) {
	const t = useTranslations("mobile.wealth");
	const { api, state } = useSession();
	const home = state.status === "signedIn" ? state.me?.homeCurrency : null;
	const toast = useToast();
	const catalog = useCurrencyInfo();
	const [read, setRead] = useState<Account | null>(null);
	const [visible, setVisible] = useState(false);
	const [busy, setBusy] = useState(false);

	async function open() {
		if (!api || busy) return;
		setBusy(true);
		try {
			setRead(await fetchAccount(api, account.id)());
			setVisible(true);
		} catch {
			toast.show({ message: t("account.loadError") });
		} finally {
			setBusy(false);
		}
	}
	return (
		<>
			<TextAction
				accessibilityLabel={`${t("update.title")}, ${account.name}`}
				disabled={disabled || busy}
				label={t("update.title")}
				onPress={() => void open()}
			/>
			{read ? (
				<UpdateBalanceSheet
					account={read}
					catalog={catalog}
					home={home ?? "USD"}
					onClose={() => setVisible(false)}
					onDone={announceEntryChange}
					visible={visible}
				/>
			) : null}
		</>
	);
}
