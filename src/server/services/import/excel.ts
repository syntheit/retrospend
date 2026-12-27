import * as XLSX from "xlsx";
import { ImportError } from "./import-error";
import { TOO_LARGE_TEXT } from "./progress-code";

/**
 * What the first sheet may come to as CSV. An Excel file is compressed, so one
 * within the 10 MB a file may have can hold several times that; the sidecar
 * takes no more than this either (maxUploadBytes in sidecar/main.go).
 */
export const MAX_SHEET_BYTES = 50 * 1024 * 1024;

/**
 * The first sheet of an Excel file as CSV text, with a warning when the file
 * has more sheets. `verb` finishes that warning ("imported", "processed").
 */
export function excelToCsv(
	file: Buffer,
	verb: string,
): { csv: string; warnings: string[] } {
	try {
		const workbook = XLSX.read(file, { type: "buffer" });
		const warnings: string[] = [];
		if (workbook.SheetNames.length > 1) {
			warnings.push(
				`Excel file contains ${workbook.SheetNames.length} sheets. Only the first sheet "${workbook.SheetNames[0]}" will be ${verb}.`,
			);
		}
		const firstSheetName = workbook.SheetNames[0];
		if (!firstSheetName) throw new Error("Excel file contains no sheets");
		const worksheet = workbook.Sheets[firstSheetName];
		if (!worksheet) throw new Error("Failed to read Excel sheet");
		const csv = XLSX.utils.sheet_to_csv(worksheet);
		if (!csv.trim()) throw new Error("Excel sheet is empty");
		if (Buffer.byteLength(csv) > MAX_SHEET_BYTES)
			throw new ImportError("too_large", TOO_LARGE_TEXT);
		return { csv, warnings };
	} catch (error) {
		if (error instanceof ImportError) throw error;
		throw new ImportError(
			"excel_unreadable",
			`Failed to process Excel file: ${error instanceof Error ? error.message : "Unknown error"}`,
		);
	}
}
