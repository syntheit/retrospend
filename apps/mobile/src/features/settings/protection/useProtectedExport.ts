import { File } from "expo-file-system";
import { useLifecycle } from "@/protection/lifecycle-context";
import { useProtected } from "@/protection/useProtected";
import type { SheetSay } from "./SheetToast";
import { useExportFlow } from "./useExportFlow";

/**
 * Export your data for a protected account: the phone's own readable copy
 * (useExportFlow.ts). Null for any other account. `records`: for an account that
 * lost some.
 */
export function useProtectedExport({
	records,
	sheet,
	onOut,
}: {
	records?: true;
	sheet?: SheetSay;
	onOut?: () => void;
} = {}) {
	const lifecycle = useLifecycle();
	const protectedNow = useProtected();
	const { busy, blocked, run } = useExportFlow({ sheet, onOut });
	if (!lifecycle || !protectedNow) return null;
	const make = async () => {
		const { uri } = await lifecycle.exportData(records && { records });
		// A zip, or the records as they are for an account whose files can't be made.
		const isZip = uri.endsWith(".zip");
		return {
			file: new File(uri),
			kind: {
				mimeType: isZip ? "application/zip" : "application/json",
				UTI: isZip ? "public.zip-archive" : "public.json",
			},
		};
	};
	return { busy, blocked, run: () => run(make) };
}
