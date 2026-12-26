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
