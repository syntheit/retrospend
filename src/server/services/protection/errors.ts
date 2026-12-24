export type ProtectionSwitchRefusal =
	/** The key set has no recovery wrap and proof: a forgotten password would lose everything. */
	| "recovery_missing"
	/** The person is in a budget book with someone else, which holds links to their own categories and accounts. */
	| "shared_budget"
	/** The account is already in the state asked for. */
	| "wrong_state"
	/** The vault or the rows are not what the phone named. Nothing changed. */
	| "stale"
	/** The phone sent no rows back while the vault holds records, and did not say that is meant. */
	| "nothing_staged"
	/** A row that does not fit the inventory, names a row that is not there, or is not stored as sent. */
	| "rows_invalid";

const MESSAGES: Record<ProtectionSwitchRefusal, string> = {
	recovery_missing: "Set up a recovery key first",
	shared_budget: "A budget shared with someone cannot be protected yet",
	wrong_state: "Advanced protection is already in that state",
	nothing_staged: "The vault holds records and no rows were sent back",
	rows_invalid: "The rows do not fit together",
	stale: "Something changed since your device last looked. Read again.",
};

/** Turning protection on or off was refused and nothing changed; the transport maps `code`. */
export class ProtectionSwitchError extends Error {
	constructor(readonly code: ProtectionSwitchRefusal) {
		super(MESSAGES[code]);
		this.name = "ProtectionSwitchError";
	}
}
