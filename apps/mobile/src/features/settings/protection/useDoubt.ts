import { useEffect, useState } from "react";
import { lookAgain, protectionRun, targetOf } from "./run";
import { useProtectionRun } from "./useProtectionRun";

/**
 * Whether it is open what protection is, after the last run or one of an
 * earlier start of the app. Asks the server again once the run's sheet is
 * closed: what was asked before that is not newer than the run. That a turn-on
 * or turn-off has happened settles it; that it has not does so only once it
 * can no longer happen. `asking` while no answer came yet.
 */
export function useDoubt() {
	const { scope, run, doubt, deps } = useProtectionRun();
	const [asking, setAsking] = useState(false);
	const closed = run === null;
	useEffect(() => {
		if (doubt || !closed || !deps) return;
		let gone = false;
		// A turn-off in doubt has its own words on the page (`confirming`), and this
		// phone goes on as protected. Of a turn-on it would say Off.
		deps.lifecycle
			.unsettled()
			.then((direction) => {
				if (!gone && direction === "on") protectionRun.recall(scope, "on");
			})
			.catch(() => undefined);
		return () => {
			gone = true;
		};
	}, [scope, doubt, closed, deps]);
	useEffect(() => {
		if (!doubt || !closed || !deps) return;
		let gone = false;
		let wasOpen = false;
		const ask = async () => {
			setAsking(true);
			const { answer, mayLand } = await lookAgain(deps);
			if (gone) return;
			setAsking(false);
			wasOpen = mayLand;
			const isSaid = answer === "protected" || answer === "unprotected";
			if (isSaid && (!mayLand || answer === targetOf(doubt.direction)))
				protectionRun.settle();
		};
		void ask();
		// A lost turn-off is settled behind the screen (account-session.ts).
		const stop = deps.lifecycle.subscribe(() => {
			if (!wasOpen) return;
			deps.lifecycle
				.unsettled()
				.then((direction) => {
					if (gone || !wasOpen || direction !== null) return;
					wasOpen = false;
					void ask();
				})
				.catch(() => undefined);
		});
		return () => {
			gone = true;
			stop();
			setAsking(false);
		};
	}, [doubt, closed, deps]);
	return { doubt, asking };
}
