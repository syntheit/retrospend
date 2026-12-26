import type {
	Problem,
	ProtectionSwitchReason,
} from "@retrospend/api-contract/common";

/** Why turning protection on or off was refused. The contract owns the codes: they leave as the problem's `reason`. */
export type ProtectionSwitchRefusal = ProtectionSwitchReason;

const MESSAGES: Record<ProtectionSwitchRefusal, string> = {
	recovery_missing: "Set up a recovery key first",
	shared_budget: "A budget shared with someone cannot be protected yet",
	import_waiting: "Finish or discard your import first",
	wrong_state: "Advanced protection is already in that state",
	nothing_staged: "The vault holds records and no rows were sent back",
	rows_invalid: "The rows do not fit together",
	receipt_mismatch: "The receipt names another vault head",
	receipts_full: "Protection was turned off as many times as it can be",
	rows_full: "More rows were sent back than an account may hold",
	stale: "Something changed since your device last looked. Read again.",
};

/** Turning protection on or off was refused and nothing changed; the transport maps `code`. */
export class ProtectionSwitchError extends Error {
	constructor(
		readonly code: ProtectionSwitchRefusal,
		/** The caller's own rows that caused it, when they are known. */
		readonly rows?: Problem["rows"],
	) {
		super(MESSAGES[code]);
		this.name = "ProtectionSwitchError";
	}
}

/** A second turn-off of an account while one runs or waits. Nothing was looked at; the same request can be sent again. */
export class TurnOffRunningError extends Error {
	constructor() {
		super("A turn-off for your account is already running");
		this.name = "TurnOffRunningError";
	}
}
