import { File } from "expo-file-system";
import { useRef, useState } from "react";
import { useTranslations } from "use-intl";
import { saveFile } from "@/lib/share";
import { useLifecycle } from "@/protection/lifecycle-context";
import { useProtected } from "@/protection/useProtected";
import { useToast } from "@/ui/Toast";
import { shareThenDelete } from "../security/exportFiles";
import type { SheetSay } from "./SheetToast";
import { useReadableQuestion } from "./useReadableQuestion";

/**
 * Export your data for a protected account: the phone's own readable copy,
 * made once the person has read what it is, and deleted when it was saved
 * or shared, however that ended. Null for any other account. `records`:
 * for an account that lost some. `onTried` runs once one was shared or could not
 * be made. `sheet`: the sheet it is started from, which says how it ended for
 * as long as it is up; the app's toast is under it.
 */
export function useProtectedExport({
	records,
	sheet,
	onTried,
}: {
	records?: true;
	sheet?: SheetSay;
	onTried?: () => void;
} = {}) {
	const t = useTranslations("protection.page");
	const toast = useToast();
	const lifecycle = useLifecycle();
	const protectedNow = useProtected();
	const ask = useReadableQuestion();
	const [busy, setBusy] = useState(false);
	const making = useRef(false);
	if (!lifecycle || !protectedNow) return null;
	const say = (message: string) =>
		sheet?.current ? sheet.current(message) : toast.show({ message });
	async function exportCopy() {
		if (making.current || !lifecycle) return;
		making.current = true;
		setBusy(true);
		try {
			const { uri } = await lifecycle.exportData(records && { records });
			// A zip, or the records as they are for an account whose files can't be made.
			const isZip = uri.endsWith(".zip");
			const saved = await shareThenDelete(new File(uri), (file) =>
				saveFile(file, {
					mimeType: isZip ? "application/zip" : "application/json",
					UTI: isZip ? "public.zip-archive" : "public.json",
				}),
			);
			if (saved) say(t("exported"));
		} catch {
			say(t("exportFailed"));
		} finally {
			making.current = false;
			setBusy(false);
			onTried?.();
		}
	}
	const run = () =>
		void ask().then((yes) => {
			if (yes) void exportCopy();
		});
	return { busy, run };
}
