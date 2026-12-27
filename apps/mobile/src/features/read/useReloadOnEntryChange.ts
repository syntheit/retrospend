import { useFocusEffect } from "expo-router";
import { useCallback, useEffect, useRef } from "react";
import { subscribeEntryChanges } from "@/features/entry/events";

/**
 * Reload when an entry was added, undone or sent from the outbox, but only
 * while this screen is the one in front. A tab kept warm behind another, or a
 * list under a detail screen, skips it: the entry announcement ended the
 * freshness of every read, so the screen asks again when it regains focus.
 * `paged`: a list whose reload goes back to its first page. A store that
 * changed by itself leaves it where it is scrolled to, only stale.
 */
export function useReloadOnEntryChange(
	reload: () => unknown,
	{ paged = false }: { paged?: boolean } = {},
): void {
	const focused = useRef(true);
	useFocusEffect(
		useCallback(() => {
			focused.current = true;
			return () => {
				focused.current = false;
			};
		}, []),
	);
	useEffect(
		() =>
			subscribeEntryChanges((fromStore) => {
				if (focused.current && !(paged && fromStore)) void reload();
			}),
		[reload, paged],
	);
}
