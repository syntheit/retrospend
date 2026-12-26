import { File } from "expo-file-system";
import * as Sharing from "expo-sharing";
import { useRef, useState } from "react";
import { useTranslations } from "use-intl";
import { usePartial } from "@/features/read/PartialNote";
import { behindAnother } from "@/protection/app-cover";
import { useLifecycle } from "@/protection/lifecycle-context";
import { useProtected } from "@/protection/useProtected";
import { showAlert } from "@/ui/alert";
import { useToast } from "@/ui/Toast";
import { shareThenDelete } from "../security/exportFiles";

/**
 * Export your data for a protected account: the phone's own readable copy,
 * made once the person has read what it is, and deleted when the share sheet
 * is done with it, however that ended. Null for any other account. `records`:
 * for an account that lost some. `onTried` runs once one was shared or could not
 * be made.
 */
export function useProtectedExport({
	records,
	onTried,
}: {
	records?: true;
	onTried?: () => void;
} = {}) {
	const t = useTranslations("protection.page");
	const tc = useTranslations("mobile.common");
	const toast = useToast();
	const lifecycle = useLifecycle();
	const protectedNow = useProtected();
	const partial = usePartial();
	const [busy, setBusy] = useState(false);
	const making = useRef(false);
	if (!lifecycle || !protectedNow) return null;
	async function exportCopy() {
		if (making.current || !lifecycle) return;
		making.current = true;
		setBusy(true);
		try {
			const { uri } = await lifecycle.exportData(records && { records });
			await shareThenDelete(new File(uri), async (file) => {
				if (!(await Sharing.isAvailableAsync()))
					throw new Error("no share sheet");
				await behindAnother(() => Sharing.shareAsync(file.uri));
			});
		} catch {
			toast.show({ message: t("exportFailed") });
		} finally {
			making.current = false;
			setBusy(false);
			onTried?.();
		}
	}
	const run = () =>
		showAlert(
			t("exportTitle"),
			t(partial ? "exportPartialBody" : "exportBody"),
			[
				{ text: tc("cancel"), style: "cancel" },
				{ text: t("exportConfirm"), onPress: () => void exportCopy() },
			],
		);
	return { busy, run };
}
