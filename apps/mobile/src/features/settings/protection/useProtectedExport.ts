import { File } from "expo-file-system";
import * as Sharing from "expo-sharing";
import { useState } from "react";
import { useTranslations } from "use-intl";
import { useLifecycle } from "@/protection/lifecycle-context";
import { useProtected } from "@/protection/useProtected";
import { useToast } from "@/ui/Toast";
import { shareThenDelete } from "../security/exportFiles";

/** Export your data for a protected account: the phone's own readable copy. Null otherwise. */
export function useProtectedExport() {
	const t = useTranslations("protection.page");
	const toast = useToast();
	const lifecycle = useLifecycle();
	const protectedNow = useProtected();
	const [busy, setBusy] = useState(false);
	if (!lifecycle || !protectedNow) return null;
	async function run() {
		if (busy || !lifecycle) return;
		setBusy(true);
		try {
			const { uri } = await lifecycle.exportData();
			await shareThenDelete(new File(uri), async (file) => {
				if (!(await Sharing.isAvailableAsync()))
					throw new Error("no share sheet");
				await Sharing.shareAsync(file.uri);
			});
		} catch {
			toast.show({ message: t("exportFailed") });
		} finally {
			setBusy(false);
		}
	}
	return { busy, run };
}
