import { readUntilKnown, type Unsure } from "@retrospend/domain/save-outcome";
import { useNetworkState } from "expo-network";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "use-intl";

export const wait = (ms: number) =>
	new Promise<void>((done) => setTimeout(done, ms));

/**
 * After a save nobody can tell of (@retrospend/domain/save-outcome): `read`
 * asks for the row, `settle` puts it under the form or ends the form on it, and
 * answers false while it is still the old one. A row that cannot be read is
 * asked for again once the network returns, and by the next press of Save.
 */
export function useUnsure<R>({
	visible = true,
	...reads
}: {
	read: () => Promise<R>;
	settle: (row: R) => boolean;
	/** It is not there: say that it failed. */
	onFailed: () => void;
	/** The sheet is open; one that is not mounted while closed leaves it out. */
	visible?: boolean;
}) {
	const online = useNetworkState().isInternetReachable !== false;
	const [state, setState] = useState<Unsure>(null);
	const latest = useRef({ ...reads, state });
	latest.current = { ...reads, state };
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
	/** Reads for the opening of the sheet it was asked in; a later one gets nothing of it. */
	const look = useCallback((settle: (row: R) => boolean, once: boolean) => {
		const mine = opening.current.now;
		const isOpen = () => mine !== 0 && opening.current.now === mine;
		const read = () => latest.current.read();
		return readUntilKnown({ read, settle, isOpen, wait, once });
	}, []);
	const run = useCallback(async () => {
		setState("checking");
		const seen = await look((row) => latest.current.settle(row), false);
		if (!seen) return;
		setState(seen === "waiting" ? seen : null);
		if (seen === "old") latest.current.onFailed();
	}, [look]);
	useEffect(() => {
		if (online && latest.current.state === "waiting") void run();
	}, [online, run]);
	return {
		state,
		run,
		/** One read, for a save or a dry run that was refused because the row changed. */
		reread: (take: (row: R) => void) =>
			look((row) => {
				take(row);
				return true;
			}, true),
	};
}

export function useUnsureText(state: Unsure): string | null {
	const t = useTranslations("moved");
	if (state === null) return null;
	return t(state === "waiting" ? "unsureWaiting" : "unsure");
}
