export type VaultErrorCode =
	/** A write's base version is not the stored one, or the id already exists. */
	| "conflict"
	/** The batch is malformed. The message never carries the offending bytes. */
	| "invalid_input"
	/** The account has no protection key set, so nothing sealed could be opened. */
	| "keys_missing"
	/** The batch would take the account past what it may hold in all (room.ts). */
	| "full";

const MESSAGES: Record<VaultErrorCode, string> = {
	conflict: "The vault records changed since they were read",
	invalid_input: "Invalid vault write",
	keys_missing: "The account has no protection keys",
	full: "The vault holds as much as an account may store",
};

/**
 * Stable codes; the v1 transport maps them (api/v1/core/serve.ts), users never see the text. `ids`
 * names the records that conflicted (ids only, never bytes) and is empty for
 * the other codes.
 */
export class VaultError extends Error {
	readonly code: VaultErrorCode;
	readonly ids: readonly string[];
	constructor(code: VaultErrorCode, ids: readonly string[] = []) {
		super(MESSAGES[code]);
		this.name = "VaultError";
		this.code = code;
		this.ids = ids;
	}
}
