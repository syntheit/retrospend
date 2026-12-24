import type { Issue } from "@retrospend/device-server";

/**
 * Every kind of issue the protected store lists (device-sync's types.ts). The
 * two named here are in the sync lane's version of that file; once it is
 * merged, `Issue["kind"]` alone says the same.
 */
export type IssueKind = Issue["kind"] | "withheld" | "dropped";

/**
 * What a person can do about each kind, by what the store does with it.
 * `retry` runs a change again, sends this phone's copy, or reads the server's
 * again. `away: "discard"` gives something up: the change, or this phone's
 * copy. `away: "dismiss"` only takes a notice off the list.
 */
export const ISSUE_ACTIONS: Record<
	IssueKind,
	{ retry: boolean; away: "discard" | "dismiss" | null }
> = {
	refused: { retry: true, away: "discard" },
	// Only news: the later change stayed.
	overwritten: { retry: false, away: "discard" },
	unreadable: { retry: true, away: "discard" },
	altered: { retry: true, away: "discard" },
	older: { retry: true, away: "discard" },
	forked: { retry: true, away: "discard" },
	missing: { retry: true, away: "discard" },
	// Reading again is all that helps: put away, the next sync lists it again.
	withheld: { retry: true, away: null },
	// Only news: what this phone can send again it sends by itself.
	dropped: { retry: false, away: "dismiss" },
};
