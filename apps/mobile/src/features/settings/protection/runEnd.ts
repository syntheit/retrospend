import type { useTranslations } from "use-intl";
import { type Reason, type Run, targetOf } from "./run";

/**
 * The one action of each refusal once it is known what protection is: back to
 * the password to try again, make a key, or close. Its words are the
 * catalog's `reason`, by the same names.
 */
export const REASON_ACTIONS: Record<Reason, "retry" | "key" | "close"> = {
	unsent_changes: "retry",
	offline: "retry",
	no_answer: "retry",
	changed: "retry",
	figures_differ: "retry",
	no_recovery_key: "key",
	foreign_keys: "close",
	app_update: "close",
	time_zone: "retry",
	password: "retry",
	// Trying again helps only once the budget is no longer shared.
	shared_budget: "close",
	// Nor before the import is over, on the web.
	import_waiting: "close",
	server_incomplete: "close",
	sync_issues: "close",
	too_many_switches: "close",
	records_lost: "close",
	nothing_left: "close",
	rows_invalid: "close",
	failed: "retry",
};

/** The refusals the person can do nothing about, so the report is offered. */
export const REPORTED: ReadonlySet<Reason> = new Set([
	"figures_differ",
	"failed",
]);

export type Ended = Extract<Run, { phase: "done" }>;

/**
 * Try again asks for the password and goes on with the run, so it is the one
 * action while nobody knows what protection is, and while the switch is made
 * but the run did not end.
 */
export function actionOf(end: Ended): "retry" | "key" | "close" {
	if (end.ok) return "close";
	const { protection, direction, stopped, reason } = end;
	if (end.again) return "retry";
	// Sending goes on after a stop; `changed` means there is nothing left to send.
	if (direction === "send")
		return reason === "changed" ||
			(!stopped && REASON_ACTIONS[reason] === "close")
			? "close"
			: "retry";
	if (protection === "unknown" || protection === targetOf(direction))
		return "retry";
	return stopped ? "close" : REASON_ACTIONS[reason];
}

type Say = ReturnType<typeof useTranslations<"protection">>;

/** Why a run ended, in one sentence. */
export function whyOf(end: Extract<Ended, { ok: false }>, t: Say): string {
	// The person's own rows are named, and listed instead of this text
	// (StoppingExpenses): without any, someone else's stop it.
	const isNamed = end.direction === "on" && end.reason === "rows_invalid";
	return end.stopped
		? t("run.stopped")
		: t(isNamed ? "turnOn.named" : `reason.${end.reason}`);
}

/** Why it ended, then what the server said protection is: never a guess. */
export function endText(end: Extract<Ended, { ok: false }>, t: Say): string {
	const now =
		end.protection === "unchanged"
			? end.direction === "on"
				? "notTurnedOn"
				: "notTurnedOff"
			: end.protection;
	return `${whyOf(end, t)} ${t(`run.${now}`)}`;
}
