import type {
	Discarding,
	DiscardRefusal,
	Issue,
	KeepRefusal,
	UndoKeepRefusal,
	UnreadableWhy,
} from "@retrospend/device-server";

/** Every kind of issue the protected store lists (device-sync's types.ts). */
export type IssueKind = Issue["kind"];

/**
 * How something listed goes away. `discard` lets go of a change, or of the
 * copy that lost. `giveUp` does so for the last copy there may be, so it asks
 * first. `dismiss` only takes a notice off the list. `confirm`: the person says
 * that it is right as it is. Null: it stays.
 */
type Away = "discard" | "giveUp" | "dismiss" | "confirm" | null;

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
	// Nobody vouches for the contents any more. It ends with the period.
	unproven: { retry: false, away: null },
	// Update balance is its other action (ProtectedIssues.tsx).
	check_balance: { retry: false, away: "record" },
	// Only news: what this phone can send again it sends by itself.
	dropped: { retry: false, away: "dismiss" },
};

const DISCARDS: Record<Discarding, Away> = {
	takes_servers: "discard",
	puts_back: "discard",
	gives_up: "giveUp",
	refused: null,
	confirms: "confirm",
};

/** What this one offers. A record that does not say what letting go does cannot be let go. */
export function actionsOf(issue: Issue): { retry: boolean; away: Away } {
	const { retry, away } = ISSUE_ACTIONS[issue.kind];
	if (away !== "record") return { retry, away };
	const { discarding = "refused" } = issue as { discarding?: Discarding };
	return { retry, away: DISCARDS[discarding] };
}

/** Whether it is about the vault itself, and no record or change of the person. */
export const isOfVault = (issue: Issue): boolean =>
	issue.kind === "unproven" || ("isHead" in issue && issue.isHead === true);

/**
 * The rows of the list: all that is listed of the vault is one, with the ways out
 * where any of it has them. The store lists one thing that is wrong with it at
 * most, and beside that the mark, which says the least. `hasMark` false: a list
 * without the mark, as that stays for as long as the period does.
 */
export function rowsOf(issues: readonly Issue[], hasMark = true): Issue[] {
	const vault = issues.filter(isOfVault);
	const told =
		vault.find(({ kind }) => kind !== "unproven") ??
		(hasMark ? vault[0] : undefined);
	const mayLeave = vault.some((i) => "mayLeave" in i && i.mayLeave);
	return issues.flatMap((issue) => {
		if (!isOfVault(issue)) return [issue];
		if (issue !== told) return [];
		return [{ ...issue, ...(mayLeave && { mayLeave }) } as Issue];
	});
}

/** The words for why a record cannot be read. */
export const UNREADABLE: Record<UnreadableWhy, "newer_app" | "missing_key"> = {
	newer_app: "newer_app",
	missing_key: "missing_key",
};

/** The words for why the store kept nothing, took nothing out again, or let nothing go, by the code it gives. A code without words does not compile. */
export const REFUSALS = {
	month_closed: "refusal.month_closed",
	not_enough_left: "refusal.not_enough_left",
	invalid: "refusal.invalid",
	no_book: "refusal.no_book",
	make_again: "refusal.make_again",
	not_found: "refusal.not_found",
	changed_since: "refusal.changed_since",
	cannot_keep: "refusal.cannot_keep",
	cannot_retry: "refusal.cannot_retry",
	record_unreadable: "refusal.record_unreadable",
	not_listed: "refusal.not_listed",
	undo_not_valid: "refusal.undo_not_valid",
	still_used: "refusal.still_used",
	DiscardRefused: "refusal.discard",
} as const satisfies Record<
	KeepRefusal | UndoKeepRefusal | DiscardRefusal,
	string
>;

/**
 * The words that differ where the listed choice is a removal: keeping the
 * choice deletes, and letting go of it keeps the record.
 */
export const REMOVAL_REFUSALS = {
	month_closed: "refusal.month_closed_removal",
	make_again: "refusal.make_again_removal",
	cannot_keep: "refusal.cannot_keep_removal",
	DiscardRefused: "refusal.discard_removal",
} as const satisfies Partial<Record<keyof typeof REFUSALS, string>>;

/** Null for a code nobody has words for. */
export function refusalOf(code: string | undefined, removal = false) {
	if (code === undefined || !Object.hasOwn(REFUSALS, code)) return null;
	const known = code as keyof typeof REFUSALS;
	const own = removal
		? REMOVAL_REFUSALS[known as keyof typeof REMOVAL_REFUSALS]
		: undefined;
	return own ?? REFUSALS[known];
}
