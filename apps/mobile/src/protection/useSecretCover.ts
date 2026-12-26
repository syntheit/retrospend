import { useLayoutEffect } from "react";
import { useTheme } from "@/theme";
import { holdCover } from "./app-cover";

/** A closing sheet is still on screen for a moment after React let go of it. */
export const LINGER_MS = 1000;

/**
 * Keeps the app out of the app switcher's picture while a secret of the person
 * is on screen, whatever the account's state and before there is one. Each
 * component that shows or takes a secret asks: a field that is `secure` or
 * `secret`, and the key's grid. Turning protection on asks from the moment its
 * sheet opens, so the cover is on before the first frame with the key.
 */
export function useSecretCover(active: boolean): void {
	const { bg } = useTheme().color;
	useLayoutEffect(() => {
		if (!active) return;
		const letGo = holdCover(bg, true);
		return () => void setTimeout(letGo, LINGER_MS);
	}, [active, bg]);
}
