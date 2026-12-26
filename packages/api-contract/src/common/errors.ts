import * as z from "zod";
import { VAULT_MAX_WRITES } from "../vault/limits";

/**
 * Stable error codes. Clients branch on `code`, never on `title` or
 * `detail`, so a code is never renamed or reused; retire one by leaving it
 * here unused. Each maps to exactly one HTTP status.
 */
export const PROBLEM_STATUS = {
	bad_request: 400,
	validation_failed: 400,
	invalid_filter: 400,
	idempotency_key_required: 400,
	unauthenticated: 401,
	forbidden: 403,
	missing_scope: 403,
	// The account has advanced protection on and the route has not been cleared
	// for it (protection/v1-allowed.ts; openapi.json marks each operation with
	// x-protected-account). Not a scope a token can gain.
	protected_account: 403,
	// The account's password is also its Advanced protection key set, so the
	// server cannot change or reset it alone (a client rotates it with the keys).
	protected_password: 403,
	// A change that needs a recent sign-in came on an older session (Advanced
	// protection turn-on: 10 minutes). The client asks the person to sign in again.
	session_not_fresh: 403,
	// Turning on Advanced protection only: the typed current password is wrong,
	// or the two-factor code is missing or wrong. Other routes keep bad_request.
	wrong_password: 400,
	// The account signs in with a secret derived on the device and the request
	// carried typed text. Not a wrong password, and no try is spent: the client
	// derives (POST /auth/prelogin) and sends the secret.
	typed_password_refused: 400,
	// The web's move of an account to the derived sign-in: the credential was
	// not derived from the password beside it. Nothing changed.
	credential_mismatch: 400,
	// Turning on Advanced protection for an account that still signs in with
	// the typed password. The person signs in once on the web, which moves it.
	account_not_moved: 409,
	two_factor_required: 400,
	wrong_two_factor_code: 400,
	// Password recovery with the recovery key (public routes under
	// /auth/recovery): the reset link is unknown, expired, used or admin-made;
	// the recovery proof is wrong; the account's keys have no recovery proof.
	invalid_token: 404,
	wrong_recovery_key: 400,
	recovery_unavailable: 409,
	not_found: 404,
	conflict: 409,
	// An expense write that named the updatedAt it last read, and the expense
	// changed since (another device edited it). Nothing was written; the client
	// reads the row again and decides.
	expense_changed: 409,
	// Confirm or skip of a recurring period that was already posted or skipped
	// (the due date named is not the template's now, or another write got there
	// first). Nothing was written; a queued write for it can be dropped.
	recurring_already_posted: 409,
	// Confirm or skip of a recurring period whose day has not come. Nothing was
	// written; a queued write for it can wait and try again later.
	recurring_not_due: 409,
	// A write that named the template's updatedAt it last read, and the template
	// changed since (another device or the web edited, posted or skipped it).
	// Nothing was written; the client reads the template again and decides.
	recurring_changed: 409,
	// An account write that named the version (or, for Update balance, the
	// balance) it last read, and the account changed since. Nothing was written;
	// the client reads the account again and decides.
	account_changed: 409,
	// A category write that named the version it last read, and the category
	// changed since (another device or the web edited it). Nothing was written;
	// the client reads the category again and decides.
	category_changed: 409,
	// A vault write from an account that has no protection key set: nothing a
	// client sealed could ever be opened, so the server refuses to hold it.
	protection_keys_missing: 409,
	// A vault write that would take the account over what it may store in all
	// (vault/limits.ts). Nothing was stored; the client keeps its changes. A write
	// that adds nothing, like a deletion, still goes through.
	vault_full: 409,
	// Turning Advanced protection on or off: the vault or the rows are not what
	// the client named. Nothing changed; it reads again and starts that step over.
	protection_rows_changed: 409,
	payload_too_large: 413,
	idempotency_in_progress: 409,
	idempotency_replay_unavailable: 409,
	idempotency_key_unknown: 404,
	idempotency_key_reused: 422,
	missing_rate: 422,
	overpay: 422,
	rate_out_of_range: 422,
	id_taken: 409,
	// An answer to your share that the expense's state refuses (see
	// shared-expenses/answer-guard.ts). Each points to Ask to fix instead.
	share_locked: 409,
	share_is_correction: 409,
	share_reject_reverses_payment: 409,
	// A category merge or delete the budget refuses (category-merge/refusals.ts).
	category_kind_mismatch: 409,
	category_closed_month: 409,
	category_income_rule: 409,
	// A sync cursor the log can no longer honor: another epoch, a position the
	// server has not reached, or one older than the kept tombstones. The client
	// drops that entity's rows and pulls again from the start.
	sync_reset_required: 410,
	rate_limited: 429,
	// A sealed text the reader may open, whose key the server cannot load
	// (key store lost or unreachable). Not a client fault; retrying later may work.
	encrypted_text_unavailable: 503,
	// A key was added since this server loaded its keys; it is loading them
	// again, and a retry of the same request opens the text.
	key_rotated: 503,
	// A money preview lost to a concurrent write twice in a row. It wrote
	// nothing; asking again gives the answer.
	preview_busy: 503,
	// A write that waited too long for someone else's, or got no connection. It
	// was rolled back: send the same request again, with the same key, after
	// `retryAfter` seconds.
	busy: 503,
	// An admin action whose cause is known (admin-failure.ts): the email server
	// refused or could not be reached, the sidecar's backup or rate sync did not
	// go through. Never carries the server's own error text.
	email_not_configured: 409,
	email_auth_failed: 502,
	email_unreachable: 502,
	email_timeout: 504,
	backup_running: 409,
	backup_unavailable: 502,
	backup_failed: 502,
	rate_sync_failed: 502,
	internal: 500,
	not_implemented: 501,
} as const satisfies Record<string, number>;

export type ProblemCode = keyof typeof PROBLEM_STATUS;

const BUSY_CODES: readonly ProblemCode[] = ["busy", "preview_busy"];
/** Whether the server was too busy: nothing was stored, and asking again answers. */
export const isBusyCode = (code: unknown): boolean =>
	BUSY_CODES.includes(code as ProblemCode);

const STALE_CODES: readonly ProblemCode[] = [
	"expense_changed",
	"account_changed",
	"recurring_changed",
];
/** Whether the row was changed since the caller read it, by whoever: nothing was written, and the newer one has to be read first. */
export const isStaleCode = (code: unknown): boolean =>
	STALE_CODES.includes(code as ProblemCode);

/** The admin action failures with a known cause, each with its own sentence on the web. */
export const ADMIN_FAILURE_CODES = [
	"email_not_configured",
	"email_auth_failed",
	"email_unreachable",
	"email_timeout",
	"backup_running",
	"backup_unavailable",
	"backup_failed",
	"rate_sync_failed",
] as const satisfies readonly ProblemCode[];

export type AdminFailureCode = (typeof ADMIN_FAILURE_CODES)[number];

/**
 * The stable reason of a refused budget (envelope) write, sent as `reason` on
 * the problem body next to the usual `code` (which stays bad_request,
 * not_found or conflict, with the status it always had). One reason per engine
 * error (EnvelopeErrorCode in @retrospend/domain/envelope/errors.ts, mapped
 * once in src/server/services/envelope/refusal-map.ts), plus
 * `budget_undo_stale` for an INVALID that reaches an undo as a 409. A client
 * parks or words a refused budget write by the reason, never by the sentence.
 */
export const BUDGET_REASONS = [
	"budget_no_book",
	"budget_book_exists",
	"budget_month_closed",
	"budget_over_cap",
	"budget_invalid",
	"budget_not_found",
	"budget_id_reused",
	"budget_already_undone",
	"budget_draft_open",
	"budget_book_in_use",
	"budget_undo_stale",
	"budget_envelope_changed",
	"budget_undo_newer_first",
] as const;

export type BudgetReason = (typeof BUDGET_REASONS)[number];

/**
 * The reason each engine error (EnvelopeErrorCode in
 * @retrospend/domain/envelope/errors.ts) leaves with, keyed by that code. The
 * one owner: the server's refusal map (src/server/services/envelope/
 * refusal-map.ts) and the device engine's typed refusals both read it, so the
 * wire and the device cannot name one code two ways. A code with no entry
 * fails to compile where either side indexes it.
 */
export const BUDGET_REASON_OF = {
	NO_BOOK: "budget_no_book",
	BOOK_EXISTS: "budget_book_exists",
	MONTH_CLOSED: "budget_month_closed",
	OVER_CAP: "budget_over_cap",
	INVALID: "budget_invalid",
	NOT_FOUND: "budget_not_found",
	ID_REUSED: "budget_id_reused",
	ALREADY_UNDONE: "budget_already_undone",
	DRAFT_OPEN: "budget_draft_open",
	BOOK_IN_USE: "budget_book_in_use",
	ENVELOPE_CHANGED: "budget_envelope_changed",
	UNDO_NEWER_FIRST: "budget_undo_newer_first",
} as const satisfies Record<string, BudgetReason>;

/**
 * Why turning Advanced protection on or off was refused: the `reason` beside
 * `code`, which alone cannot tell the two conflicts apart. Nothing changed in
 * any of them.
 */
export const PROTECTION_SWITCH_REASONS = [
	/** 409 recovery_unavailable: the key set has no recovery key, so a forgotten password would lose everything. */
	"recovery_missing",
	/** 409 conflict: the person is in a budget with someone else, which names their own categories and accounts. */
	"shared_budget",
	/** 409 conflict: an import is queued, being read or waits for review. Turning on would delete it, so it is finished or discarded first. */
	"import_waiting",
	/** 409 conflict: the account is in the state asked for already. */
	"wrong_state",
	/** 409 protection_rows_changed: the vault or the rows are not what the device named. Read again. */
	"stale",
	/** 400: only the settings row came back while the vault holds records, and `nothingToRestore` was not set. */
	"nothing_staged",
	/** 400: a row does not fit the inventory, names a row that is not the person's, or cannot be stored as sent. With no `rows` at a turn-on: another person's row names one of theirs. */
	"rows_invalid",
	/** 400: the receipt names another vault head than the commit. */
	"receipt_mismatch",
	/** 409 conflict: the account holds as many receipts as are kept. Turning on is refused first, so nobody is left unable to turn off. */
	"receipts_full",
	/** 409 conflict: more rows were sent back than any vault holds. */
	"rows_full",
] as const;

export type ProtectionSwitchReason = (typeof PROTECTION_SWITCH_REASONS)[number];

export const PROBLEM_CODES = Object.keys(PROBLEM_STATUS) as ProblemCode[];

/** Media type of every error response (RFC 9457). */
export const PROBLEM_CONTENT_TYPE = "application/problem+json";

/**
 * The `type` URI for a code. A URN, not a URL: self-hosted servers have no
 * shared docs host, and RFC 9457 only needs a stable identifier.
 */
export function problemType(code: ProblemCode): string {
	return `urn:retrospend:problem:${code}`;
}

/** Most rows a refusal names. */
export const PROBLEM_MAX_ROWS = 20;

export const problemIssueSchema = z.object({
	path: z.string().meta({ description: "Dotted path of the bad field." }),
	message: z.string(),
});

/**
 * RFC 9457 problem details plus the extension members we use: the stable
 * `code`, field `errors` for validation failures, `requiredScope` for
 * missing_scope, `retryAfter` (seconds) for rate_limited and busy, `conflictIds` for
 * a vault write conflict, and `reason` for a refused budget write (with
 * `availableMinor` on budget_over_cap) or a refused switch of protection. Advanced
 * protection adds three 403 codes:
 * `protected_account` (the route is not cleared for the account),
 * `protected_password` (the password is changed with the keys, through the
 * protection routes) and `session_not_fresh` (sign in again). Sign-in adds
 * `typed_password_refused` (derive the sign-in secret, never send the typed
 * password) and `account_not_moved` (sign in once on the web first). Recovery adds
 * `invalid_token` (the reset link is not usable), `wrong_recovery_key` and
 * `recovery_unavailable` (keys made before the recovery proof existed).
 */
export const problemSchema = z
	.object({
		type: z.string(),
		title: z.string(),
		status: z.int(),
		code: z.enum(PROBLEM_CODES as [ProblemCode, ...ProblemCode[]]),
		detail: z.string().optional(),
		instance: z.string().optional(),
		errors: z.array(problemIssueSchema).optional(),
		requiredScope: z.string().optional(),
		retryAfter: z.int().optional(),
		reason: z
			.enum([...BUDGET_REASONS, ...PROTECTION_SWITCH_REASONS])
			.optional()
			.meta({
				description:
					"On a refused budget write: the stable reason to match on (budget_month_closed, budget_over_cap, budget_id_reused, ...). `code` stays bad_request, not_found or conflict, with the same status. On a refused turn-on, turn-off or upload of rows for Advanced protection: recovery_missing, shared_budget, import_waiting, wrong_state, stale, nothing_staged, rows_invalid, receipt_mismatch, receipts_full or rows_full. `conflict` alone does not say whether protection is in that state already (wrong_state), a budget with someone else stops it (shared_budget), an import is not over yet (import_waiting) or it was turned off too many times (receipts_full).",
			}),
		rows: z
			.array(
				z.object({
					table: z.string().meta({
						description: "The table, as the protection inventory names it.",
					}),
					id: z.string().meta({
						description:
							"The row's primary key; the parts of a key of two columns are separated by a space. A part of a spread expense adds its parent's id after its own, the same way.",
					}),
				}),
			)
			.max(PROBLEM_MAX_ROWS)
			.optional()
			.meta({
				description:
					"On `reason` rows_invalid, when they are known: your own rows that name a row which is another person's, or which you did not send, 20 at most. File them again, or leave them out, and retry.",
			}),
		availableMinor: z.int().optional().meta({
			description:
				"On `budget_over_cap`: the most the source envelope holds, in integer minor units of the budget's currency.",
		}),
		conflictIds: z.array(z.string()).max(VAULT_MAX_WRITES).optional().meta({
			description:
				"On a vault write conflict: the ids of the records whose base version is stale. Ids only; nothing was stored.",
		}),
	})
	.meta({ id: "Problem" });

export type Problem = z.infer<typeof problemSchema>;
