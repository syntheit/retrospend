import { useEffect, useState } from "react";
import { useTranslations } from "use-intl";
import { asideNote } from "@/data/device-store";
import { accountScope } from "@/data/scope";
import { deviceStore } from "@/data/sqlite-store";
import { showAlert } from "@/ui/alert";
import { useSession } from "./session";

/**
 * Says once that what the old phone had not sent could not be opened, after a
 * sign-in on a phone restored from a backup (data/device-store.ts). Each start
 * says it again until the person has closed it.
 */
export function SetAsideNotice() {
	const t = useTranslations("mobile");
	const { state, baseUrl } = useSession();
	const meId = state.status === "signedIn" ? (state.me?.id ?? null) : null;
	const [note, setNote] = useState<string | null>(null);

	useEffect(() => {
		if (!baseUrl || !meId) return;
		const key = asideNote(accountScope(baseUrl, meId));
		let over = false;
		deviceStore.get(key).then(
			(found) => {
				if (found !== null && !over) setNote(key);
			},
			() => undefined,
		);
		return () => {
			over = true;
		};
	}, [baseUrl, meId]);

	useEffect(() => {
		if (!note) return;
		setNote(null);
		showAlert(t("account.oldPhoneUnsent"), undefined, [
			{
				text: t("common.close"),
				onPress: () => void deviceStore.delete(note).catch(() => undefined),
			},
		]);
	}, [note, t]);

	return null;
}
