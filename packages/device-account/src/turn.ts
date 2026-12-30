// How turning protection on or off goes on and ends, for the flow and the screens.
import type { PreviewResult } from "@retrospend/api-contract";
import type { ProtectionSwitchReason } from "@retrospend/api-contract/errors";
import type { Issue } from "@retrospend/device-sync/types";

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

export const STOP_REASONS = [
	"unsent_changes",
	"offline",
	"changed",
	"figures_differ",
	"no_recovery_key",
	/** This phone did not make the account's keys, so it does not turn protection on with them. */
	"foreign_keys",
	/** The account has no time zone yet, and the server does not take this phone's. */
	"time_zone",
	"app_update",
	/** The password is wrong, was changed elsewhere, or nobody typed it for this run. */
	"password",
	/** The person is in a budget with someone else, which cannot be protected yet. */
	"shared_budget",
	/** An import is not over yet, and turning on would delete it. */
	"import_waiting",
	/** The server says OFF and shows no proof that it has this phone's rows: everything stays here. */
	"server_incomplete",
	/** Something among the sync issues has to be settled first; `detail` is its kind. */
	"sync_issues",
	/** A record is lost for good, so no turn-off can say that it gave everything back. */
	"records_lost",
	/** Of an account that lost records, no row but its settings can be read. */
	"nothing_left",
	/** The server cannot store a row as it is, so trying again changes nothing. */
	"rows_invalid",
	/** The account was turned on and off as many times as it can be. */
	"too_many_switches",
	"failed",
] as const;
export type Reason = (typeof STOP_REASONS)[number];

/** What a refused commit means to the person, and what GET /me/protection says is in the way of one. */
export const REFUSALS: Readonly<Record<ProtectionSwitchReason, Reason>> = {
	recovery_missing: "no_recovery_key",
	shared_budget: "shared_budget",
	import_waiting: "import_waiting",
	// `run` looks where the account is first.
	wrong_state: "changed",
	stale: "changed",
	nothing_staged: "changed",
	receipt_mismatch: "changed",
	rows_invalid: "rows_invalid",
	receipts_full: "too_many_switches",
	// No row of a vault comes to this: a vault holds less.
	rows_full: "failed",
};

/** What this phone's own code says a run stopped at, beside the store's issues, the tables and the routes. */
export const STOP_WORDS = [
	"stopped",
	"locked",
	"offline",
	"syncing",
	"time_zone",
	"signed_out",
	"busy",
] as const;
export type StopWord = (typeof STOP_WORDS)[number];

/**
 * How a call that got no answer fails: fetch's own error, device-sync's
 * wrapping of one, and the app's time limit (withTimeout). Anything else
 * without a status is a mistake of ours and must not read as a lost connection.
 */
export const NO_ANSWER: ReadonlySet<string> = new Set([
	"TypeError",
	"AbortError",
	"VaultFailure",
	"unavailable",
]);

/** Whether a call failed because no answer came: the one rule for it, here and on the screens. */
export function gotNoAnswer(error: unknown): boolean {
	const { status, code, name } = (error ?? {}) as {
		status?: number;
		code?: string;
		name?: string;
	};
	return status === undefined && NO_ANSWER.has(code ?? name ?? "");
}

/**
 * Why an issue keeps protection on; null for news. The phone alone can tell that
 * the rows it gives back are the vault's: a record it has no good copy of, or
 * a choice nobody made yet, would be lost with the vault.
 */
export const KEEPS_ON: Readonly<Record<Issue["kind"], Reason | null>> = {
	overwritten: null,
	dropped: null,
	refused: "sync_issues",
	held: "sync_issues",
	set_aside: "sync_issues",
	altered: "sync_issues",
	older: "sync_issues",
	forked: "sync_issues",
	missing: "sync_issues",
	check_balance: "sync_issues",
	// A newer app may have made it, which an update can read.
	unreadable: "app_update",
	withheld: "server_incomplete",
	// It is a mark on the vault and nothing to settle. What it means for a turn-off
	// the receipt says (device-sync, period.ts).
	unproven: null,
};

export type TurnResult =
	| { ok: true }
	| {
			ok: false;
			reason: Reason;
			/** Names of code: what it stopped at. One of a server's making can be any text. */
			detail?: string;
			/** What stopped a turn-off can't be settled any more: all that is left is turning it off without those records. */
			without?: true;
			/**
			 * It is certain that protection is as it was: no commit left the phone, in
			 * this run or in one before it that nobody knows the end of, and the
			 * server did not say it was switched already. Left out: nobody can say.
			 */
			nothingSent?: true;
			/** With `rows_invalid`: the person's own rows it is about, as the server named them. */
			rows?: { table: string; id: string }[];
	  };
/**
 * What trying to settle a switch without an answer came to. `retry`: nobody can
 * say yet. `password`: of a turn-off only, whose own run can still settle it.
 */
export type Settled = "settled" | "retry" | "password";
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
