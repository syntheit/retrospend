import { useEffect, useRef, useState } from "react";
import { AccessibilityInfo } from "react-native";
import type { SheetSay } from "@/features/settings/protection/SheetToast";
import { useIsExporting } from "@/features/settings/protection/useExportFlow";
import { useToast } from "@/ui/Toast";

/**
 * How something in a row ended, said in that row where the list is in a sheet:
 * that covers the app's toast, which says it everywhere else. `say`: for an
 * export (useExportFlow.ts). `tell`: anything else. `clear`: before it is tried
 * again.
 */
export function useSaidHere(inSheet: boolean) {
	const [said, setSaid] = useState<string | null>(null);
	const say: SheetSay = useRef(null);
	const toast = useToast();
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
		// The composer can close before it ends: then the toast is seen.
		return () => {
			say.current = null;
		};
	}, [inSheet]);
	const tell = (message: string) =>
		say.current ? say.current(message) : toast.show({ message });
	return { said, say, tell, clear: () => setSaid(null) };
}
