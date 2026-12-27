import {
	type RowRead,
	readInTime,
	readUntilKnown,
	type Unsure,
} from "@retrospend/domain/save-outcome";
import { useNetworkState } from "expo-network";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "use-intl";
import { type Failed, useFailureText } from "@/lib/failure";

const wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

/** A read of the API that is given up when it takes too long. */
export function rowRead<R>(
	read: (options: { signal: AbortSignal }) => Promise<R>,
): RowRead<R> {
	let request = new AbortController();
	return {
		read: () => {
			request = new AbortController();
			return read({ signal: request.signal });
		},
		cancel: () => request.abort(),
		wait,
	};
}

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
	read: (options: { signal: AbortSignal }) => Promise<R>;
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
	/** Whether the opening of the sheet it was asked in is still there; a later one gets nothing of its reads. */
	const openNow = () => {
		const mine = opening.current.now;
		return () => mine !== 0 && opening.current.now === mine;
	};
	const run = useCallback(async () => {
		// Asked for after the sheet closed: it would open next time on "checking".
		if (opening.current.now === 0) return;
		setState("checking");
		const end = await readUntilKnown({
			...rowRead((options) => latest.current.read(options)),
			settle: (row) => latest.current.settle(row),
			isOpen: openNow(),
		});
		if (!end) return;
		setState(end === "waiting" ? end : null);
		if (end === "old") latest.current.onFailed();
	}, []);
	useEffect(() => {
		if (online && latest.current.state === "waiting") void run();
	}, [online, run]);
	return {
		state,
		run,
		/** For a caller that sends the same save again: it says so while that is out, and when it is over. */
		hold: setState,
		/** One read, for a save or a dry run that was refused because the row changed. False when it got no answer. */
		reread: async (take: (row: R) => void): Promise<boolean> => {
			const isOpen = openNow();
			const answer = await readInTime(rowRead(latest.current.read));
			if (answer && isOpen()) take(answer.row);
			return answer !== null;
		},
	};
}

export function useUnsureText(state: Unsure): string | null {
	const t = useTranslations("moved");
	if (state === null) return null;
	return t(state === "waiting" ? "unsureWaiting" : "unsure");
}

/**
 * What is said above the button (BarNote) of a save that got no answer, or that
 * failed: `words` for any failure with none of its own.
 */
export function useSaveText({
	unsure = null,
	failed,
	words,
}: {
	unsure?: Unsure;
	failed: Failed;
	words: string;
}): string | null {
	const say = useFailureText();
	const text = useUnsureText(unsure);
	return text ?? (failed ? say(failed, words) : null);
}
