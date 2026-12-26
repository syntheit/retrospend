import { File } from "expo-file-system";
import { useRef, useState } from "react";
import { useTranslations } from "use-intl";
import { usePartial } from "@/features/read/PartialNote";
import { saveFile } from "@/lib/share";
import { useLifecycle } from "@/protection/lifecycle-context";
import { useProtected } from "@/protection/useProtected";
import { showAlert } from "@/ui/alert";
import { useToast } from "@/ui/Toast";
import { shareThenDelete } from "../security/exportFiles";

/**
 * Export your data for a protected account: the phone's own readable copy,
 * made once the person has read what it is, and deleted when it was saved
 * or shared, however that ended. Null for any other account. `records`:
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
			// A zip, or the records as they are for an account whose files can't be made.
			const isZip = uri.endsWith(".zip");
			await shareThenDelete(new File(uri), (file) =>
				saveFile(file, {
					mimeType: isZip ? "application/zip" : "application/json",
					UTI: isZip ? "public.zip-archive" : "public.json",
				}),
			);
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
