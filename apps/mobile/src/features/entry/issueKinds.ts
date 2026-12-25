import type {
	Discarding,
	Issue,
	UnreadableWhy,
} from "@retrospend/device-server";

/** Every kind of issue the protected store lists (device-sync's types.ts). */
export type IssueKind = Issue["kind"];

/**
 * How something listed goes away. `discard` lets go of a change, or of the
 * copy that lost. `giveUp` does so for the last copy there may be, so it asks
 * first. `dismiss` only takes a notice off the list. Null: it stays.
 */
type Away = "discard" | "giveUp" | "dismiss" | null;

/**
 * What a person can do about each kind, by what the store does with it.
 * `retry` runs a change again, puts back what was set aside, or reads a record
 * again. `record`: what letting go does depends on the copies there are, and
 * the store says it with each issue (DISCARDS).
 */
export const ISSUE_ACTIONS: Record<
	IssueKind,
	{ retry: boolean; away: Away | "record" }
> = {
	refused: { retry: true, away: "discard" },
	// Only news: the later change stayed.
	overwritten: { retry: false, away: "discard" },
	// It waits for the protection period it was made in, and goes on by itself.
	held: { retry: false, away: "discard" },
	set_aside: { retry: true, away: "giveUp" },
	unreadable: { retry: true, away: "record" },
	altered: { retry: true, away: "record" },
	older: { retry: true, away: "record" },
	forked: { retry: true, away: "record" },
	missing: { retry: true, away: "record" },
	withheld: { retry: true, away: "record" },
	// Only news: what this phone can send again it sends by itself.
	dropped: { retry: false, away: "dismiss" },
};

const DISCARDS: Record<Discarding, Away> = {
	takes_servers: "discard",
	puts_back: "discard",
	gives_up: "giveUp",
	refused: null,
};

/** What this one offers. A record that does not say what letting go does cannot be let go. */
export function actionsOf(issue: Issue): { retry: boolean; away: Away } {
	const { retry, away } = ISSUE_ACTIONS[issue.kind];
	if (away !== "record") return { retry, away };
	const { discarding = "refused" } = issue as { discarding?: Discarding };
	return { retry, away: DISCARDS[discarding] };
}

/** The words for why a record cannot be read. */
export const UNREADABLE: Record<UnreadableWhy, "newer_app" | "missing_key"> = {
	newer_app: "newer_app",
	missing_key: "missing_key",
};
