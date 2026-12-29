import { useNetworkState } from "expo-network";
import { useCallback, useEffect, useState } from "react";
import { isServerFault } from "@/auth/errors";
import { ASK_AGAIN_MS } from "@/protection/useAnswersAgain";
import { type Doubt, lookAgain, protectionRun, targetOf } from "./run";
import { useProtectionRun } from "./useProtectionRun";

/**
 * Whether it is open what protection is, after the last run or one of an
 * earlier start of the app. While no run's sheet is open the phone tries to
 * settle that by itself, and then asks the server: that a turn-on or turn-off
 * has happened settles it; that it has not does so only once it can no longer
 * happen.
 *
 * `isUnread`: not looked at yet, so nobody may say Off. `asking` while no answer
 * came yet. `next`: what the person can do about it, `check` (look again) or, of
 * a turn-off, `password` (another run may settle it). `isSilent`: the server has not
 * answered since the doubt, so nothing that needs it is offered.
 */
export function useDoubt() {
	const { scope, run, doubt, deps } = useProtectionRun();
	const online = useNetworkState().isInternetReachable !== false;
	const [asking, setAsking] = useState(false);
	const [next, setNext] = useState<"check" | "password">("check");
	const [checks, setChecks] = useState(0);
	const [heardIn, setHeardIn] = useState<Doubt | null>(null);
	const [lookedAt, setLookedAt] = useState<string | null>(null);
	const check = useCallback(() => setChecks((n) => n + 1), []);
	const closed = run === null;
	useEffect(() => {
		if (doubt || !closed || !deps) return;
		let gone = false;
		const look = () =>
			void deps.lifecycle
				.unsettled()
				.then((direction) => {
					if (gone) return;
					// A turn-off in doubt has its own words on the page (`confirming`), and
					// this phone goes on as protected. Of a turn-on it would say Off.
					if (direction === "on") protectionRun.recall(scope, "on");
					setLookedAt(scope);
				})
				// Nobody can tell yet: looked at again when the lifecycle has news.
				.catch(() => undefined);
		look();
		const stop = deps.lifecycle.subscribe(look);
		return () => {
			gone = true;
			stop();
		};
	}, [scope, doubt, closed, deps]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: a connection that is back and Check again both ask anew
	useEffect(() => {
		if (!doubt || !closed || !deps) return;
		const { direction } = doubt;
		let gone = false;
		let wasOpen = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const ask = async (isQuiet = false) => {
			if (!isQuiet) setAsking(true);
			await deps.lifecycle.settle().catch(() => undefined);
			// A proxy answers for a server that is away: as silent as no answer, for
			// what is offered here. What may be said of protection stays with `answer`.
			let isAway = false;
			const readBack = () =>
				deps.readBack((error) => {
					isAway = isServerFault(error);
				});
			const { answer, mayLand } = await lookAgain({ ...deps, readBack });
			if (gone) return;
			const isNoAnswer = answer === null || isAway;
			setAsking(false);
			setHeardIn(isNoAnswer ? null : doubt);
			if (isNoAnswer) timer = setTimeout(() => void ask(true), ASK_AGAIN_MS);
			// A turn-on needs no password for that: looking again does all a run could.
			setNext(isNoAnswer || direction === "on" ? "check" : "password");
			wasOpen = mayLand;
			const isSaid = answer === "protected" || answer === "unprotected";
			if (isSaid && (!mayLand || answer === targetOf(direction)))
				protectionRun.settle();
		};
		void ask();
		// A lost turn-off is settled behind the screen (account-session.ts).
		const stop = deps.lifecycle.subscribe(() => {
			if (!wasOpen) return;
			deps.lifecycle
				.unsettled()
				.then((still) => {
					if (gone || !wasOpen || still !== null) return;
					wasOpen = false;
					void ask();
				})
				.catch(() => undefined);
		});
		return () => {
			gone = true;
			clearTimeout(timer);
			stop();
			setAsking(false);
		};
	}, [doubt, closed, deps, online, checks]);
	const isUnread = deps !== null && !doubt && lookedAt !== scope;
	const isSilent = doubt !== null && heardIn !== doubt;
	return { doubt, asking, next, check, isUnread, isSilent };
}
