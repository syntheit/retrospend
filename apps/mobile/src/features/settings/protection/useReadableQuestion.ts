import { useTranslations } from "use-intl";
import { usePartial } from "@/features/read/PartialNote";
import { showAlert } from "@/ui/alert";

/**
 * The question before a readable copy of a protected account leaves the app,
 * one for every export of one. It also says when records may be missing from
 * the copy. Resolves true for Export.
 */
export function useReadableQuestion(): () => Promise<boolean> {
	const t = useTranslations("protection.page");
	const tc = useTranslations("mobile.common");
	const partial = usePartial();
	return () =>
		new Promise((answer) => {
			showAlert(
				t("exportTitle"),
				t(partial ? "exportPartialBody" : "exportBody"),
				[
					{ text: tc("cancel"), style: "cancel", onPress: () => answer(false) },
					{ text: t("exportConfirm"), onPress: () => answer(true) },
				],
			);
		});
}
