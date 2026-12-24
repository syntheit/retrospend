import { router, usePathname } from "expo-router";
import { useEffect, useSyncExternalStore } from "react";
import { useLock } from "@/protection/useLock";
import { sheetsOpen, subscribeSheets } from "@/ui/openSheets";
import { SHEET_LEAVES_MS } from "@/ui/sheetContext";
import { ElsewhereSheet } from "./ElsewhereSheet";
import { protectionRun } from "./run";
import { useProtectionRun } from "./useProtectionRun";
import { useTurnedOffElsewhere } from "./useTurnedOffElsewhere";

/** Screens pushed over the tabs, where a sheet of theirs would not show or would cover another. */
const OVER_TABS = /^\/(settings|account|shared|gallery)(\/|$)/;

/**
 * Opens the question by itself, once per start of the app: over the tabs only,
 * and never over another sheet, the lock screen or a run.
 */
export function ElsewhereOffer() {
	const { scope, run } = useProtectionRun();
	const pending = useTurnedOffElsewhere() !== null;
	const lock = useLock();
	const onTabs = !OVER_TABS.test(usePathname());
	const sheets = useSyncExternalStore(subscribeSheets, sheetsOpen);
	const free =
		pending && lock === "open" && onTabs && run === null && sheets === 0;
	useEffect(() => {
		if (!free) return;
		// A sheet that has just closed is still leaving.
		const timer = setTimeout(() => protectionRun.offer(scope), SHEET_LEAVES_MS);
		return () => clearTimeout(timer);
	}, [free, scope]);
	return (
		<ElsewhereSheet
			host="app"
			onConfirm={() => {
				// Refused when another account signed in meanwhile.
				if (protectionRun.show(scope, "send"))
					router.push("/settings/protection" as never);
			}}
		/>
	);
}
