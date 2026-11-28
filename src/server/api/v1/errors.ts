import { ORPCError } from "@orpc/server";
import {
	PROBLEM_STATUS,
	type Problem,
	type ProblemCode,
	problemType,
} from "@retrospend/api-contract/common";
import { ID_TAKEN_MESSAGE } from "@retrospend/domain/id-taken";
import { PREVIEW_BUSY_MESSAGE } from "~/server/services/preview/busy";

const TITLES: Record<ProblemCode, string> = {
	bad_request: "Bad request",
	validation_failed: "Validation failed",
	invalid_filter: "Invalid filter",
	idempotency_key_required: "Idempotency-Key required",
	unauthenticated: "Not signed in",
	forbidden: "Forbidden",
	missing_scope: "Missing scope",
	protected_account: "Advanced protection is on",
	protected_password: "The password is protected",
	session_not_fresh: "Sign in again to do this",
	wrong_password: "Current password is incorrect",
	two_factor_required: "Two-factor code required",
	wrong_two_factor_code: "Two-factor code is incorrect",
	invalid_token: "Invalid or expired link",
	wrong_recovery_key: "Recovery key is incorrect",
	recovery_unavailable: "Recovery is not available",
	not_found: "Not found",
	conflict: "Conflict",
	expense_changed: "Expense changed",
	recurring_already_posted: "Already confirmed or skipped",
	recurring_not_due: "Not due yet",
	recurring_changed: "Recurring expense changed",
	account_changed: "Account changed",
	category_changed: "Category changed",
	budget_no_book: "No budget yet",
	budget_book_exists: "A budget already exists",
	budget_month_closed: "Month closed",
	budget_over_cap: "More than the envelope holds",
	budget_invalid: "Budget change refused",
	budget_not_found: "Budget item not found",
	budget_id_reused: "Id already used for another change",
	budget_already_undone: "Already undone",
	budget_draft_open: "A plan is already open",
	budget_book_in_use: "The budget holds work of its own",
	budget_undo_stale: "Undo no longer applies",
	protection_keys_missing: "Protection keys are missing",
	payload_too_large: "Upload too large",
	idempotency_in_progress: "Request in progress",
	idempotency_replay_unavailable: "Response not stored",
	idempotency_key_reused: "Idempotency-Key reused",
	missing_rate: "No rate for that currency",
	overpay: "More than is owed",
	rate_out_of_range: "Rate too far from the stored rate",
	id_taken: ID_TAKEN_MESSAGE,
	share_locked: "This expense is settled",
	category_kind_mismatch: "Expense and income categories cannot be merged",
	category_closed_month: "A closed month files these in different envelopes",
	category_income_rule: "An income rule uses this category",
	share_is_correction: "A correction cannot be rejected",
	share_reject_reverses_payment: "Your share is already paid",
	sync_reset_required: "Pull again from the start",
	rate_limited: "Too many requests",
	encrypted_text_unavailable: "Encrypted text unavailable",
	key_rotated: "Encryption key changed, try again",
	preview_busy: PREVIEW_BUSY_MESSAGE,
	email_not_configured: "Email is not set up",
	email_auth_failed: "The email server refused the sign-in",
	email_unreachable: "The email server is unreachable",
	email_timeout: "The email server timed out",
	backup_running: "A backup is already running",
	backup_unavailable: "The backup service is unavailable",
	backup_failed: "The backup did not start",
	rate_sync_failed: "Rate sync failed",
	internal: "Server error",
	not_implemented: "Not implemented",
};

/** oRPC's own codes (thrown by the framework) mapped to ours. */
const ORPC_CODES: Record<string, ProblemCode> = {
	BAD_REQUEST: "bad_request",
	UNAUTHORIZED: "unauthenticated",
	FORBIDDEN: "forbidden",
	NOT_FOUND: "not_found",
	CONFLICT: "conflict",
	TOO_MANY_REQUESTS: "rate_limited",
	NOT_IMPLEMENTED: "not_implemented",
};

type ProblemExtras = Pick<
	Problem,
	"requiredScope" | "retryAfter" | "errors" | "conflictIds" | "availableMinor"
>;

function isProblemCode(code: string): code is ProblemCode {
	return code in PROBLEM_STATUS;
}

/** Throw this from v1 code: an error that leaves as problem+json. */
export function problem(
	code: ProblemCode,
	detail?: string,
	extras: ProblemExtras = {},
) {
	return new ORPCError(code, {
		status: PROBLEM_STATUS[code],
		message: detail ?? TITLES[code],
		data: extras,
	});
}

type Issue = {
	path?: readonly (PropertyKey | { key: PropertyKey })[];
	message: string;
};

function issuesOf(cause: unknown): Issue[] | null {
	const issues = (cause as { issues?: unknown } | null)?.issues;
	return Array.isArray(issues) ? (issues as Issue[]) : null;
}

function issuePath(issue: Issue): string {
	return (issue.path ?? [])
		.map((p) => String(typeof p === "object" ? p.key : p))
		.join(".");
}

/**
 * The body of every v1 error response (RFC 9457). Our own problems carry
 * their code; framework errors are mapped, input validation lists the bad
 * fields, and anything unexpected is a bare `internal` so no stack or
 * message from inside the server leaks out.
 */
export function encodeProblem(error: ORPCError<string, unknown>): Problem {
	const issues = issuesOf(error.cause);
	let code: ProblemCode;
	if (isProblemCode(error.code)) code = error.code;
	else if (error.code === "BAD_REQUEST" && issues) code = "validation_failed";
	else code = ORPC_CODES[error.code] ?? "internal";

	const own = isProblemCode(error.code);
	const body: Problem = {
		type: problemType(code),
		title: TITLES[code],
		status: PROBLEM_STATUS[code],
		code,
	};
	if (own && error.message !== TITLES[code]) body.detail = error.message;
	if (own) Object.assign(body, error.data as ProblemExtras);
	if (code === "validation_failed" && issues) {
		body.errors = issues.map((i) => ({
			path: issuePath(i),
			message: i.message,
		}));
	}
	return body;
}
