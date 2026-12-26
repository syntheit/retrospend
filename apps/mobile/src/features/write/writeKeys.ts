import { useCallback, useRef } from "react";
import { newClientId } from "@/data/ids";

/**
 * Keys of writes the server confirmed. The server replays a key for a day, so
 * a sheet that stays mounted (write, Undo, open again, Save) must not send the
 * same one again: it would get the first answer back and change nothing. A key
 * the write failed with is not here, so a retry still replays.
 */
const spentKeys = new Set<string>();

/** Its write is confirmed: no other one may carry it. */
export function spendKey(key: string): void {
	spentKeys.add(key);
}

/**
 * One id per name for as long as `of` is the same. It names what the write is
 * about, or the opening of the sheet (`openingOf`), and never what the person
 * types: a corrected amount keeps the id, so the server refuses it beside a
 * first one that got no answer. A confirmed write retires its ids by itself.
 */
export function useWriteIds(of: string | null) {
	const state = useRef({ of: "", ids: new Map<string, string>() });
	if (of !== null && state.current.of !== of) {
		state.current = { of, ids: new Map() };
	}
	const idFor = useCallback((name: string): string => {
		const { ids } = state.current;
		// All of them: a row under the write's key has an id of its own.
		if ([...ids.values()].some((id) => spentKeys.has(id))) ids.clear();
		const known = ids.get(name);
		if (known) return known;
		const made = newClientId();
		ids.set(name, made);
		return made;
	}, []);
	const reset = useCallback(() => {
		state.current = { of: "", ids: new Map() };
	}, []);
	return { idFor, reset };
}

/** What `useWriteIds` is given by a form whose every opening is another write. */
export const openingOf = (visible = true): string =>
	visible ? "open" : "closed";
