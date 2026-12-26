import { CategoryMergeRefusal } from "@retrospend/domain/category-merge/refusals";
import { CategoryChangedError } from "@retrospend/domain/category-version";
import { IdTakenError } from "@retrospend/domain/id-taken";
import { RecurringRefusal } from "@retrospend/domain/recurring-post/refusals";
import type { TRPCError } from "@trpc/server";
import { ZodError, z } from "zod";
import { KeyedWriteError, KeyRefusedError } from "~/server/api/keyed-write";
import { ProtectedAccountError } from "~/server/api/protection/guard";
import { uniqueViolation } from "~/server/api/unique-violation";
import { textUnavailableProblem } from "~/server/crypto/field-open";
import { TransactionTimeoutError } from "~/server/db-tx";
import { AdminFailureError } from "~/server/services/admin-failure";
import {
	CredentialMismatchError,
	TypedPasswordError,
} from "~/server/services/auth/credential";
import { envelopeRefusalOf } from "~/server/services/envelope/refusal-map";
import { RateOutOfRangeError } from "~/server/services/payments/rate-band";
import { PreviewBusyError } from "~/server/services/preview/busy";
import { ProtectedPasswordError } from "~/server/services/protection-keys/password-writes";
import { RowChangedError } from "~/server/services/row-changed";
import { ShareAnswerRefusedError } from "~/server/services/shared-expenses/answer-guard";

/**
 * Field errors for input validation failures, in the flattened
 * `{ formErrors, fieldErrors }` shape the client reads from `data.zodError`.
 */
export function zodErrorData(error: TRPCError) {
	return error.cause instanceof ZodError ? z.flattenError(error.cause) : null;
}

/**
 * A refusal the web shows in its own words, by a code (the API v1 problem
 * code of the same name; for a budget refusal, the v1 `reason`), not by the
 * English message.
 */
export function problemCode(error: TRPCError) {
	if (error.cause instanceof PreviewBusyError) return "preview_busy";
	if (error.cause instanceof TransactionTimeoutError) return "busy";
	if (error instanceof KeyedWriteError || error instanceof KeyRefusedError)
		return error.problem;
	if (error instanceof ProtectedAccountError) return "protected_account";
	if (error instanceof ProtectedPasswordError) return "protected_password";
	if (error instanceof TypedPasswordError) return "typed_password_refused";
	if (error instanceof CredentialMismatchError) return "credential_mismatch";
	if (error instanceof RateOutOfRangeError) return "rate_out_of_range";
	if (error instanceof AdminFailureError) return error.problem;
	if (error instanceof ShareAnswerRefusedError) return error.problem;
	if (error instanceof RowChangedError) return error.problem;
	if (error.cause instanceof RecurringRefusal && error.cause.kind === "changed")
		return "recurring_changed";
	if (error.cause instanceof CategoryMergeRefusal) return error.cause.problem;
	if (error.cause instanceof CategoryChangedError) return "category_changed";
	if (error.cause instanceof IdTakenError) return "id_taken";
	// A budget refusal: the same reason v1 sends (the one map in refusal-map.ts).
	const budget = envelopeRefusalOf(error);
	if (budget) return budget.reason;
	if (error.code === "CONFLICT") {
		const taken = uniqueViolation(error.cause);
		if (taken) return taken.problem;
	}
	return textUnavailableProblem(error);
}

/** What a client reads when the server failed in a way it did not plan for. */
export const INTERNAL_MESSAGE = "Something went wrong";

/**
 * The stack frames of an error, without its header. V8 starts a stack with
 * `${name}: ${message}`, and a message can run over several lines and even
 * look like a frame, so the header is cut by the message itself. A stack
 * that does not carry the message gives no frames: fail closed.
 */
function framesOf(error: Error): string[] {
	const stack = error.stack ?? "";
	const at = error.message ? stack.indexOf(error.message) : stack.indexOf("\n");
	if (at < 0) return [];
	const after = stack.slice(at + error.message.length);
	return after
		.split("\n")
		.filter((line) => line.startsWith("    at "))
		.slice(0, 8);
}

/**
 * The line the server logs for an unexpected failure, with nothing the user
 * wrote in it: Prisma's and a plain error's message can carry values, so only
 * the error's name, the database's code and table, and the stack frames go.
 */
export function describeInternalError(
	path: string | undefined,
	error: TRPCError,
) {
	const cause = error.cause ?? error;
	const name = cause instanceof Error ? cause.name : typeof cause;
	const meta = cause as { code?: unknown; meta?: { modelName?: unknown } };
	const detail = [meta.code, meta.meta?.modelName]
		.filter((part): part is string => typeof part === "string")
		.join(" ");
	const frames = cause instanceof Error ? framesOf(cause) : [];
	return [
		`[trpc] ${path ?? "unknown"} failed: ${name}${detail ? ` ${detail}` : ""}`,
		...frames,
	].join("\n");
}

/**
 * The tRPC handler's `onError`: the client gets a generic message for what
 * the code did not plan for, and the server keeps a line about it.
 */
export function onTrpcError({
	error,
	path,
}: {
	error: TRPCError;
	path: string | undefined;
}) {
	if (error.code === "INTERNAL_SERVER_ERROR")
		console.error(describeInternalError(path, error));
	// Not a crash, but a server where this comes often needs a look.
	else if (error.cause instanceof TransactionTimeoutError)
		console.error(`[trpc] ${path ?? "unknown"} busy: ${error.cause.name}`);
}

export function errorFormatter<
	TShape extends { data: object; message: string },
>({ shape, error }: { shape: TShape; error: TRPCError }) {
	// Whatever the code did not plan for (a database error, a bug) is
	// INTERNAL_SERVER_ERROR, and its text is the library's own: file paths,
	// table and key names. Refusals the code throws on purpose carry other codes.
	// A refused input's own message is all its issues as JSON: the first one is
	// the sentence its schema says, which a form shows.
	const [refused] = error.cause instanceof ZodError ? error.cause.issues : [];
	const message =
		error.code === "INTERNAL_SERVER_ERROR"
			? INTERNAL_MESSAGE
			: (refused?.message ?? shape.message);
	// tRPC adds the server's stack to the shape outside production: file paths
	// and the original message. Nothing reads it, so it never leaves.
	const { stack: _stack, ...data } = shape.data as { stack?: unknown };
	return {
		...shape,
		message,
		data: {
			...(data as Omit<TShape["data"], "stack">),
			zodError: zodErrorData(error),
			problem: problemCode(error),
		},
	};
}
