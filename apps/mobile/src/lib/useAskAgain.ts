import { useContext, useEffect, useRef, useState } from "react";
import { SheetContext } from "@/ui/sheetContext";

/** The pause before a dry run the server was too busy for is asked again. */
export const ASK_AGAIN_MS = 3000;
/** How long the pause grows to while the server stays busy. */
export const ASK_AGAIN_MAX_MS = 30_000;

/**
 * The one way back from a busy dry run: while `busy` holds, it is asked again
 * after a pause, so Save or Confirm never stays off until the sheet is opened
 * anew. The caller asks again either by depending on the returned count or in
 * `ask`, and `busy` must go false while it asks, so a slow answer is never
 * overtaken by the next question. Each pause is twice the last one, so a busy
 * server is not asked harder; `of` names the question, and another one starts
 * short again. In a closed sheet nothing is asked.
 */
export function useAskAgain(
	busy: boolean,
	ask?: () => void,
	of?: unknown,
): number {
	const [asked, setAsked] = useState(0);
	const latest = useRef(ask);
	latest.current = ask;
	const pauses = useRef({ of, grown: 0 });
	if (pauses.current.of !== of) pauses.current = { of, grown: 0 };
	const shown = useContext(SheetContext)?.visible ?? true;
	useEffect(() => {
		if (!shown) pauses.current.grown = 0;
		if (!busy || !shown) return;
		const timer = setTimeout(
			() => {
				pauses.current.grown += 1;
				setAsked((n) => n + 1);
				latest.current?.();
			},
			Math.min(ASK_AGAIN_MS * 2 ** pauses.current.grown, ASK_AGAIN_MAX_MS),
		);
		return () => clearTimeout(timer);
	}, [busy, shown]);
	return asked;
}
