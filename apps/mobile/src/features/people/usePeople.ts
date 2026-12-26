import { useMemo } from "react";
import { useSession } from "@/auth/session";
import { ENTITY_CACHE_LIMIT } from "@/features/read/loadCached";
import { useCachedRead } from "@/features/read/useCachedRead";
import { useReloadOnEntryChange } from "@/features/read/useReloadOnEntryChange";
import {
	fetchOverview,
	fetchPerson,
	OVERVIEW_CACHE,
	type PersonRef,
	personCache,
} from "./source";

/** The People overview, cache first. Also feeds the person filter in Activity. */
export function usePeopleOverview() {
	const { api } = useSession();
	const fetch = useMemo(() => (api ? fetchOverview(api) : null), [api]);
	const read = useCachedRead(OVERVIEW_CACHE, fetch);
	const { reload } = read;
	// A person added from the top bar, or an entry added or undone.
	useReloadOnEntryChange(reload);
	return read;
}

/** One person's page, cache first. */
export function usePerson(ref: PersonRef) {
	const { api } = useSession();
	const fetch = useMemo(
		() => (api ? fetchPerson(api, { type: ref.type, id: ref.id }) : null),
		[api, ref.type, ref.id],
	);
	const read = useCachedRead(personCache(ref), fetch, {
		prefix: "person.",
		keep: ENTITY_CACHE_LIMIT,
	});
	// An expense added from the page changes what is owed.
	useReloadOnEntryChange(read.reload);
	return read;
}
