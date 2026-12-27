import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import * as XLSX from "xlsx";
import { REPO_ROOT } from "~/test/uiRules/paths";
import { excelToCsv, MAX_SHEET_BYTES } from "./excel";

/** An Excel file of `rows` rows with a cell of 30,000 characters each. */
function sheetOf(rows: number): Buffer {
	const book = XLSX.utils.book_new();
	const cell = "x".repeat(30_000);
	XLSX.utils.book_append_sheet(
		book,
		XLSX.utils.aoa_to_sheet(Array.from({ length: rows }, () => [cell])),
	);
	return XLSX.write(book, {
		type: "buffer",
		bookType: "xlsx",
		compression: true,
	});
}

describe("an Excel file as CSV", () => {
	it("may come to more than the 10 MB of the file itself", () => {
		const file = sheetOf(500);
		expect(file.length).toBeLessThan(10 * 1024 * 1024);
		const { csv } = excelToCsv(file, "imported");
		// 500 rows of 30,000 characters and a line end.
		expect(csv.trimEnd().length).toBe(500 * 30_001 - 1);
	});

	it("is refused by name over the limit", () => {
		const rows = Math.ceil(MAX_SHEET_BYTES / 30_001) + 1;
		expect(() => excelToCsv(sheetOf(rows), "imported")).toThrow(
			expect.objectContaining({
				code: "too_large",
				message: "This file is too large to read",
			}),
		);
	}, 60_000);

	it("still says what is wrong with one it cannot read", () => {
		expect(() => excelToCsv(Buffer.from(""), "imported")).toThrow(
			expect.objectContaining({ code: "excel_unreadable" }),
		);
	});

	it("fits what the sidecar takes, with room for the form around it", () => {
		const main = readFileSync(join(REPO_ROOT, "sidecar/main.go"), "utf8");
		const megabytes = Number(/maxUploadBytes = (\d+) << 20/.exec(main)?.[1]);
		expect(megabytes * 1024 * 1024).toBeGreaterThan(MAX_SHEET_BYTES);
	});
});
