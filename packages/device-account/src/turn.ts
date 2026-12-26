// How turning protection on or off goes on and ends, for the flow and the screens.
import type { PreviewResult } from "@retrospend/api-contract";

export type TurnOnStep =
	| "checking"
	| "reading"
	| "sealing"
	| "verifying"
	| "finishing"
	/** Changes this phone still had, after protection was turned off elsewhere. */
	| "sending";

export interface Progress {
	step: TurnOnStep;
	done: number;
	total: number;
}

export type TurnResult =
	| { ok: true }
	| {
			ok: false;
			reason:
				| "unsent_changes"
				| "offline"
				| "changed"
				| "figures_differ"
				| "no_recovery_key"
				/** This phone did not make the account's keys, so it does not turn protection on with them. */
				| "foreign_keys"
				/** The account has no time zone yet, and the server does not take this phone's. */
				| "time_zone"
				| "app_update"
				/** The password is wrong, was changed elsewhere, or nobody typed it for this run. */
				| "password"
				/** The person is in a budget with someone else, which cannot be protected yet. */
				| "shared_budget"
				/** An import is not over yet, and turning on would delete it. */
				| "import_waiting"
				/** The server says OFF and shows no proof that it has this phone's rows: everything stays here. */
				| "server_incomplete"
				/** Something among the sync issues has to be settled first; `detail` is its kind. */
				| "sync_issues"
				/** A record is lost for good, so no turn-off can say that it gave everything back. */
				| "records_lost"
				/** Of an account that lost records, no row but its settings can be read. */
				| "nothing_left"
				/** The server cannot store a row as it is, so trying again changes nothing. */
				| "rows_invalid"
				/** The account was turned on and off as many times as it can be. */
				| "too_many_switches"
				| "failed";
			detail?: string;
			/** What stopped a turn-off can't be settled any more: all that is left is turning it off without those records. */
			without?: true;
			/** With `rows_invalid`: the person's own rows it is about, as the server named them. */
			rows?: { table: string; id: string }[];
	  };
export type Refused = Extract<TurnResult, { ok: false }>;

/** What the person is shown before they say yes. */
export interface WithoutPreview {
	/** Of the rows that go back: the turn-off sends these, or stops. */
	digest: string;
	/** Records nobody here can open. */
	lost: number;
	/** More may be lost than that: the vault holds something back, or its head cannot be read. */
	isUnsure: boolean;
	/** Rows that go because one they belong to is lost. */
	along: number;
	/** Rows from an older copy. */
	older: number;
	losesBudget: boolean;
	losesSettings: boolean;
	/** Whether other phones can read the receipt. Without it each of them has to sign out to go on. */
	knowsPeriod: boolean;
	/** The figures that move and those that do not. One that cannot be read is in neither. */
	diff: PreviewResult;
}
