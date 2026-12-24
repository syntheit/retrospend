import { screenChoices } from "@/data/sqlite-store";
import { addRecent, parseRecents } from "./rules";

const KEY = "search.recent";

/** The searches you ran lately, newest first. A failed read is an empty list. */
export function readRecents(): string[] {
	try {
		return parseRecents(screenChoices.get(KEY));
	} catch {
		return [];
	}
}

/** Remembers one search and returns the new list. */
export function rememberSearch(query: string): string[] {
	const next = addRecent(readRecents(), query);
	try {
		screenChoices.set(KEY, JSON.stringify(next));
	} catch {
		// Recent searches are a convenience; the screen works without them.
	}
	return next;
}

export function clearRecents(): void {
	try {
		screenChoices.set(KEY, null);
	} catch {
		// Nothing to clear if the store is unreachable.
	}
}
