import { useEffect, useRef, useState } from "react";

/** The pause before a dry run the server was too busy for is asked again. */
export const ASK_AGAIN_MS = 3000;

/**
 * The one way back from a busy dry run: while `busy` holds, it is asked again
 * after a pause, so Save or Confirm never stays off until the sheet is opened
 * anew. The caller asks again either by depending on the returned count or in
 * `ask`, and `busy` must go false while it asks, so a slow answer is never
 * overtaken by the next question.
 */
export function useAskAgain(busy: boolean, ask?: () => void): number {
	const [asked, setAsked] = useState(0);
	const latest = useRef(ask);
	latest.current = ask;
	useEffect(() => {
		if (!busy) return;
		const timer = setTimeout(() => {
			setAsked((n) => n + 1);
			latest.current?.();
		}, ASK_AGAIN_MS);
		return () => clearTimeout(timer);
	}, [busy]);
	return asked;
}
