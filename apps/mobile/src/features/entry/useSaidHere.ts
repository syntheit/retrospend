import { useEffect, useRef, useState } from "react";
import { AccessibilityInfo } from "react-native";
import type { SheetSay } from "@/features/settings/protection/SheetToast";
import { useIsExporting } from "@/features/settings/protection/useExportFlow";

/**
 * How an export ended, said in its row where the list is in a sheet: that covers
 * the app's toast, which says it everywhere else.
 */
export function useSaidHere(inSheet: boolean) {
	const [said, setSaid] = useState<string | null>(null);
	const say: SheetSay = useRef(null);
	const isExporting = useIsExporting();
	useEffect(() => {
		if (isExporting) setSaid(null);
	}, [isExporting]);
	useEffect(() => {
		if (!inSheet) return;
		say.current = (message) => {
			setSaid(message);
			AccessibilityInfo.announceForAccessibility(message);
		};
		// The composer can close while a file is made: then the toast is seen.
		return () => {
			say.current = null;
		};
	}, [inSheet]);
	return { said, say };
}
