import { useEffect, useState } from "react";
import { protectionRun } from "./run";
import { useProtectionRun } from "./useProtectionRun";

/**
 * Whether the last run left it open what protection is. Asks the server again
 * once its sheet is closed: what was asked before that is not newer than the
 * run. `asking` while no answer came yet.
 */
export function useDoubt() {
	const { run, doubt, deps } = useProtectionRun();
	const [asking, setAsking] = useState(false);
	const closed = run === null;
	useEffect(() => {
		if (!doubt || !closed || !deps) return;
		let gone = false;
		setAsking(true);
		void deps.readBack().then((answer) => {
			if (gone) return;
			setAsking(false);
			if (answer === "protected" || answer === "unprotected")
				protectionRun.settle();
		});
		return () => {
			gone = true;
			setAsking(false);
		};
	}, [doubt, closed, deps]);
	return { doubt, asking };
}
