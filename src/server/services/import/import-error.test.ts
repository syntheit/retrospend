import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMockDb } from "~/test/mock-db";
import { ImportQueueService } from "../import-queue.service";

const env = vi.hoisted(() => ({
	SIDECAR_URL: "http://sidecar:8080" as string | undefined,
	WORKER_API_KEY: "key" as string | undefined,
	NODE_ENV: "test",
}));
vi.mock("~/env", () => ({ env }));
vi.mock("~/server/services/protection/now", () => ({
	isProtectedNow: async () => false,
}));
vi.mock("~/server/services/protection/hold-unprotected", () => ({
	holdUnprotected: vi.fn(),
}));
vi.mock("~/server/services/settings", () => ({
	getAppSettings: async () => ({ maxConcurrentImportJobs: 3 }),
}));
const ai = vi.hoisted(() => ({ on: true, allowed: true }));
vi.mock("~/server/services/ai-access.service", () => ({
	AI_IMPORT_OFF_MESSAGE: "off",
	isAiImportEnabled: async () => ai.on,
	resolveAiAccess: async () => ({
		allowed: ai.allowed,
		effectiveMode: "LOCAL",
	}),
}));
const importer = vi.fn();
vi.stubGlobal("fetch", importer);

/** What the log says of a job that failed. */
async function logged(
	type: "CSV" | "BANK_STATEMENT",
	text: string | null,
	file = "a.csv",
) {
	const db = createMockDb();
	db.importJob.findFirst
		.mockResolvedValueOnce({
			id: "job-1",
			userId: "u",
			type,
			fileName: file,
			fileType: file.split(".")[1],
			fileData: text === null ? null : Buffer.from(text).toString("base64"),
		})
		.mockResolvedValue(null);
	db.importJob.update.mockResolvedValue({ id: "job-1" });
	const line = vi.spyOn(console, "error").mockImplementation(() => {});
	await new ImportQueueService(db as never).processQueue("u");
	const calls = line.mock.calls;
	line.mockRestore();
	return calls.find(
		([text]) => text === "Job processing error for job-1:",
	)?.[1];
}

beforeEach(() => {
	Object.assign(env, {
		SIDECAR_URL: "http://sidecar:8080",
		WORKER_API_KEY: "key",
	});
	Object.assign(ai, { on: true, allowed: true });
	importer.mockReset().mockResolvedValue(new Response(""));
});

describe("the log of a failed import", () => {
	it("tells a server that is not set up from one that does not answer, and both from a bad file", async () => {
		const statement = () => logged("BANK_STATEMENT", "a,b");
		expect(await statement()).toBe("importer_no_rows");
		importer.mockResolvedValue(new Response("Dr Smith", { status: 502 }));
		expect(await statement()).toBe("importer_http_502");
		importer.mockRejectedValue(new DOMException("late", "AbortError"));
		expect(await statement()).toBe("importer_timeout");
		importer.mockRejectedValue(
			new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } }),
		);
		expect(await statement()).toBe("ECONNREFUSED");
		ai.allowed = false;
		expect(await statement()).toBe("ai_quota");
		ai.allowed = true;
		env.WORKER_API_KEY = undefined;
		expect(await statement()).toBe("importer_not_configured");
		env.SIDECAR_URL = undefined;
		expect(await statement()).toBe("importer_not_configured");
		ai.on = false;
		expect(await logged("BANK_STATEMENT", "x", "a.pdf")).toBe("ai_import_off");
	});

	it("tells what is wrong with a file", async () => {
		expect(await logged("CSV", null)).toBe("file_missing");
		expect(await logged("CSV", "title,amount\n")).toBe("csv_empty");
		expect(await logged("CSV", "title,amount\nDr Smith,x\n")).toBe(
			"csv_no_rows",
		);
		expect(await logged("CSV", "", "a.xlsx")).toBe("file_missing");
		expect(await logged("CSV", "PK\u0003\u0004 no sheet", "a.xlsx")).toBe(
			"excel_unreadable",
		);
	});
});
