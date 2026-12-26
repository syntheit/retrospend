import { useNetworkState } from "expo-network";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "use-intl";

/** Nobody can tell whether the save went through: its row is being read, or cannot be read yet. */
export type Unsure = "checking" | "waiting" | null;

/**
 * After a save nobody can tell of (@retrospend/domain/save-outcome). `check`
 * reads the row and settles the form on it, or answers false while the row
 * cannot be read; it is then asked again once the network returns, and by the
 * next press of Save. `isOpen`: whether the form it began on is still there, for
 * a `check` to ask once it has read.
 */
export function useUnsure(
	check: (isOpen: () => boolean) => Promise<boolean>,
	/** The sheet is open; one that is not mounted while closed leaves it out. */
	visible = true,
) {
	const online = useNetworkState().isInternetReachable !== false;
	const [state, setState] = useState<Unsure>(null);
	const latest = useRef({ check, state });
	latest.current = { check, state };
	/** Which opening of the sheet this is; 0 while it is closed. */
	const opening = useRef({ now: 0, last: 0 });
	useEffect(() => {
		if (!visible) return;
		opening.current.now = ++opening.current.last;
		return () => {
			opening.current.now = 0;
			setState(null);
		};
	}, [visible]);
	const run = useCallback(async () => {
		const mine = opening.current.now;
		const isOpen = () => mine !== 0 && opening.current.now === mine;
		setState("checking");
		const isKnown = await latest.current.check(isOpen);
		if (isOpen()) setState(isKnown ? null : "waiting");
	}, []);
	useEffect(() => {
		if (online && latest.current.state === "waiting") void run();
	}, [online, run]);
	return { state, run };
}

export function useUnsureText(state: Unsure): string | null {
	const t = useTranslations("moved");
	if (state === null) return null;
	return t(state === "waiting" ? "unsureWaiting" : "unsure");
}
