import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useSession } from "@/auth/session";
import { accountScope } from "@/data/scope";
import { protectionState } from "./state";

/** How soon a screen that is up asks again by itself while the server is away. */
export const ASK_AGAIN_MS = 10_000;

/**
 * Goes up each time the server answers the signed-in account after it had not:
 * a phone can stay online while its server is away, so what a screen could not
 * read then is asked for again on this, not on the network alone.
 */
export function useAnswersAgain(): number {
	const { state, baseUrl } = useSession();
	const userId = state.status === "signedIn" ? (state.me?.id ?? null) : null;
	const scope = baseUrl && userId ? accountScope(baseUrl, userId) : null;
	const answers = useSyncExternalStore(
		protectionState.subscribeHeard,
		() => scope !== null && protectionState.isHeard(scope),
	);
	const [times, setTimes] = useState(0);
	const did = useRef(answers);
	useEffect(() => {
		if (answers && !did.current) setTimes((n) => n + 1);
		did.current = answers;
	}, [answers]);
	return times;
}
