import { errorCode } from "~/server/error-code";
import { TOO_LARGE_TEXT } from "./progress-code";

/** What stopped an import: `importer_http_502`, `importer_timeout`, `csv_empty`. */
type ImportErrorCode =
	| "file_missing"
	| "csv_unreadable"
	| "csv_empty"
	| "csv_no_rows"
	| "excel_unreadable"
	| "ai_import_off"
	| "ai_quota"
	| "importer_not_configured"
	| `importer_http_${number}`
	| "importer_no_answer"
	| "importer_refused"
	| "importer_no_rows"
	| "importer_timeout"
	| "too_large"
	| "protected_account";

/**
 * A failure of an import job. The message is for its owner and can quote the
 * file; the log gets the code (error-code.ts).
 */
export class ImportError extends Error {
	override readonly name = "ImportError";
	constructor(
		readonly code: ImportErrorCode,
		message: string,
	) {
		super(message);
	}
}

/**
 * The sidecar's own error line as the job's error. Its text can quote the file
 * or a provider, so only a code the app knows says more than that it failed.
 */
export const refusedBy = (line: { code?: unknown }): ImportError =>
	line.code === "too_large"
		? new ImportError("too_large", TOO_LARGE_TEXT)
		: new ImportError("importer_refused", "Could not read this statement");

/** The code a failed job keeps beside its text, for the screens that say it in the person's language. */
export const failureCode = (error: unknown): string | null =>
	error instanceof ImportError && error.code === "too_large"
		? error.code
		: null;

/** A line of the sidecar's answer that is no JSON is passed over; the failure one names is not. */
export function passOver(error: unknown, jobId: string, length: number): void {
	if (error instanceof ImportError) throw error;
	console.error(
		`Failed to read an importer response line of ${jobId} (${length} chars):`,
		errorCode(error),
	);
}
