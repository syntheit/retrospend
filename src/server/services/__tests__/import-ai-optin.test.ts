import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMockDb } from "~/test/mock-db";
import {
	AI_IMPORT_OFF_MESSAGE,
	importProviderFor,
	isAiImportEnabled,
	readSidecarModels,
} from "../ai-access.service";
import { ImportQueueService } from "../import-queue.service";

vi.mock("~/env", () => ({
	env: {
		SIDECAR_URL: "http://sidecar:8080",
		WORKER_API_KEY: "worker-key",
		OPENROUTER_API_KEY: "or-key",
		NODE_ENV: "test",
	},
}));

// Unprotected: the state read needs the real database client.
vi.mock("~/server/services/protection/now", () => ({
	isProtectedNow: vi.fn().mockResolvedValue(false),
}));
vi.mock("~/server/services/protection/hold-unprotected", () => ({
	holdUnprotected: vi.fn(),
}));

vi.mock("~/server/services/settings", () => ({
	getAppSettings: vi.fn().mockResolvedValue({
		maxConcurrentImportJobs: 3,
		externalAiAccessMode: "BLACKLIST",
		monthlyLocalAiTokenQuota: 1_000_000,
		monthlyExternalAiTokenQuota: 1_000_000,
	}),
}));

const BANK_CSV = Buffer.from(
	"Fecha,Detalle,Importe\n2024-06-15,Cafe,-10",
).toString("base64");
const RETROSPEND_CSV = Buffer.from(
	"title,amount,currency,date\nCoffee,10,USD,2024-06-15",
).toString("base64");

const importer = () =>
	new Response(
		`${JSON.stringify({
			type: "result",
			data: [{ title: "Cafe", amount: 10, currency: "USD", date: "2024-06-15" }],
			metadata: { totalTokensUsed: 5 },
		})}\n`,
	);

function queuedJob(fileType: string, fileData: string, type = "BANK_STATEMENT") {
	return {
		id: "job-1",
		userId: "user-1",
		status: "QUEUED",
		type,
		fileName: `statement.${fileType}`,
		fileSize: 100,
		fileType,
		fileData,
		createdAt: new Date("2024-06-01"),
	};
}

describe("AI import opt-in", () => {
	let db: ReturnType<typeof createMockDb>;
	let service: ImportQueueService;
	let fetchMock: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		vi.clearAllMocks();
		db = createMockDb();
		service = new ImportQueueService(db as never);
		fetchMock = vi.fn(async () => importer());
		vi.stubGlobal("fetch", fetchMock);
	});
	afterEach(() => vi.unstubAllGlobals());

	function optedIn(on: boolean) {
		db.user.findUnique.mockResolvedValue({
			aiMode: "LOCAL",
			aiImportEnabled: on,
			externalAiAllowed: null,
			role: "USER",
		});
		db.aiUsage.findUnique.mockResolvedValue(null);
	}

	describe("reading the setting", () => {
		it("is off for an account that never turned it on", async () => {
			optedIn(false);
			expect(await isAiImportEnabled(db as never, "user-1")).toBe(false);
		});

		it("is on once the account turned it on", async () => {
			optedIn(true);
			expect(await isAiImportEnabled(db as never, "user-1")).toBe(true);
		});

		it("is off for a missing user", async () => {
			db.user.findUnique.mockResolvedValue(null);
			expect(await isAiImportEnabled(db as never, "ghost")).toBe(false);
		});
	});

	describe("a queued statement with the setting off", () => {
		it("never sends a PDF to a provider and fails the job", async () => {
			optedIn(false);
			db.importJob.findFirst
				.mockResolvedValueOnce(queuedJob("pdf", "JVBERg=="))
				.mockResolvedValueOnce(null);
			db.importJob.update.mockResolvedValue({});

			await service.processQueue("user-1");

			expect(fetchMock).not.toHaveBeenCalled();
			const failed = db.importJob.update.mock.calls.find(
				(c) => (c[0] as { data: { status?: string } }).data.status === "FAILED",
			);
			expect(failed).toBeDefined();
			expect(JSON.stringify(failed)).toContain(AI_IMPORT_OFF_MESSAGE);
		});

		it("reads a spreadsheet with the plain CSV reader instead", async () => {
			optedIn(false);
			db.importJob.findFirst
				.mockResolvedValueOnce(queuedJob("csv", RETROSPEND_CSV))
				.mockResolvedValueOnce(null);
			db.importJob.update.mockResolvedValue({});

			await service.processQueue("user-1");

			expect(fetchMock).not.toHaveBeenCalled();
			expect(db.importJob.update).toHaveBeenCalledWith(
				expect.objectContaining({
					data: expect.objectContaining({
						status: "READY_FOR_REVIEW",
						totalTransactions: 1,
					}),
				}),
			);
		});
	});

	describe("a bank spreadsheet queued while on, read after the setting was turned off", () => {
		it("fails saying AI import is off, not a CSV column error", async () => {
			optedIn(false);
			db.importJob.findFirst
				.mockResolvedValueOnce(queuedJob("csv", BANK_CSV))
				.mockResolvedValueOnce(null);
			db.importJob.update.mockResolvedValue({});

			await service.processQueue("user-1");

			const failed = db.importJob.update.mock.calls.find(
				(c) => (c[0] as { data: { status?: string } }).data.status === "FAILED",
			);
			const text = JSON.stringify(failed);
			expect(text).toContain(AI_IMPORT_OFF_MESSAGE);
			expect(text).not.toContain("title");
			expect(fetchMock).not.toHaveBeenCalled();
		});
	});

	describe("a queued statement with the setting on", () => {
		it("goes to the sidecar, on the provider the account uses", async () => {
			optedIn(true);
			db.importJob.findFirst
				.mockResolvedValueOnce(queuedJob("pdf", "JVBERg=="))
				.mockResolvedValueOnce(null);
			db.importJob.update.mockResolvedValue({});
			db.aiUsage.upsert.mockResolvedValue({});

			await service.processQueue("user-1");

			expect(fetchMock).toHaveBeenCalledTimes(1);
			const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
			expect(url).toBe("http://sidecar:8080/process");
			expect((init.body as FormData).get("provider")).toBe("local");
			expect(db.importJob.update).toHaveBeenCalledWith(
				expect.objectContaining({
					data: expect.objectContaining({ status: "READY_FOR_REVIEW" }),
				}),
			);
		});
	});

	describe("the progress a statement reports", () => {
		it("is stored as a code from the fixed list, null for any other text, and complete at the end", async () => {
			optedIn(true);
			const line = (message: string, percent: number) =>
				JSON.stringify({ type: "progress", percent, message });
			fetchMock.mockImplementation(
				async () =>
					new Response(
						[
							line("Extracting text from PDF...", 5),
							line("Parsing bank statement (pages 1-3)...", 20),
							line("Enriching transactions (batch 2/5)...", 60),
							line("Row 3: Coto Supermercado, ARS 12.500", 70),
							JSON.stringify({
								type: "result",
								data: [
									{ title: "Cafe", amount: 10, currency: "USD", date: "2024-06-15" },
								],
								metadata: { totalTokensUsed: 5 },
							}),
						].join("\n") + "\n",
					),
			);
			db.importJob.findFirst
				.mockResolvedValueOnce(queuedJob("pdf", "JVBERg=="))
				.mockResolvedValueOnce(null);
			db.importJob.update.mockResolvedValue({});
			db.aiUsage.upsert.mockResolvedValue({});

			await service.processQueue("user-1");

			const stored = db.importJob.update.mock.calls
				.map((c) => (c[0] as { data: { statusMessage?: string | null } }).data)
				.filter((d) => "statusMessage" in d)
				.map((d) => d.statusMessage);
			expect(stored).toEqual([
				"reading",
				"parsing_pages:1-3",
				"enriching_batch:2/5",
				null,
				"complete",
			]);
		});
	});

	describe("a statement the importer refuses", () => {
		/** What the job is failed with when the importer ends on `line`. */
		async function failedWith(line: object, end: string) {
			optedIn(true);
			fetchMock.mockImplementation(
				async () => new Response(`${JSON.stringify(line)}${end}`),
			);
			db.importJob.findFirst
				.mockResolvedValueOnce(queuedJob("pdf", "JVBERg=="))
				.mockResolvedValueOnce(null);
			db.importJob.update.mockResolvedValue({});
			await service.processQueue("user-1");
			return db.importJob.update.mock.calls
				.map((c) => (c[0] as { data: Record<string, unknown> }).data)
				.find((d) => d.status === "FAILED");
		}
		const tooLarge = {
			type: "error",
			code: "too_large",
			message: "Processing failed: the PDF is too much to read",
		};

		it.each(["\n", ""])("says so when the file is over a limit (line end %j)", async (end) => {
			expect(await failedWith(tooLarge, end)).toMatchObject({
				errorMessage: "This file is too large to read",
				statusMessage: "too_large",
			});
		});

		it("keeps the importer's own words, which can quote the file, out of it", async () => {
			const failed = await failedWith(
				{ type: "error", message: "Processing failed: Coto 12.500" },
				"\n",
			);
			expect(failed).toMatchObject({
				errorMessage: "Could not read this statement",
				statusMessage: null,
			});
		});
	});

	describe("createJob", () => {
		const input = (fileType: string) => ({
			fileName: `statement.${fileType}`,
			fileSize: 100,
			fileType,
			type: "BANK_STATEMENT" as const,
			fileData: BANK_CSV,
		});

		it("refuses a PDF while the setting is off", async () => {
			optedIn(false);
			await expect(service.createJob("user-1", input("pdf"))).rejects.toMatchObject(
				{ code: "FORBIDDEN", message: AI_IMPORT_OFF_MESSAGE },
			);
			expect(db.importJob.create).not.toHaveBeenCalled();
		});

		it("queues a spreadsheet while the setting is off, to be read as a Retrospend CSV", async () => {
			optedIn(false);
			db.importJob.create.mockResolvedValue(queuedJob("csv", BANK_CSV));
			db.importJob.findFirst.mockResolvedValue(null);

			await service.createJob("user-1", input("csv"));

			expect(db.importJob.create).toHaveBeenCalledWith(
				expect.objectContaining({
					data: expect.objectContaining({ type: "BANK_STATEMENT" }),
				}),
			);
		});

		it("a bank spreadsheet created while off, then read, fails saying AI import is off", async () => {
			optedIn(false);
			const job = queuedJob("csv", BANK_CSV);
			db.importJob.create.mockResolvedValue(job);
			db.importJob.findFirst
				.mockResolvedValueOnce(job)
				.mockResolvedValueOnce(null);
			db.importJob.update.mockResolvedValue({});

			await service.createJob("user-1", input("csv"));
			await vi.waitFor(() => {
				const failed = db.importJob.update.mock.calls.find(
					(c) =>
						(c[0] as { data: { status?: string } }).data.status === "FAILED",
				);
				expect(JSON.stringify(failed)).toContain(AI_IMPORT_OFF_MESSAGE);
			});
			expect(fetchMock).not.toHaveBeenCalled();
		});

		it("queues a PDF as a statement job when the setting is on", async () => {
			optedIn(true);
			db.importJob.create.mockResolvedValue(queuedJob("pdf", BANK_CSV));
			db.importJob.findFirst.mockResolvedValue(null);

			await service.createJob("user-1", input("pdf"));

			expect(db.importJob.create).toHaveBeenCalledWith(
				expect.objectContaining({
					data: expect.objectContaining({ type: "BANK_STATEMENT" }),
				}),
			);
		});

		it("does not look at the setting for a plain CSV import", async () => {
			db.importJob.create.mockResolvedValue(queuedJob("csv", RETROSPEND_CSV, "CSV"));
			db.importJob.findFirst.mockResolvedValue(null);

			await service.createJob("user-1", { ...input("csv"), type: "CSV" });

			expect(db.user.findUnique).not.toHaveBeenCalled();
		});
	});
});

describe("the provider that would read a file", () => {
	afterEach(() => vi.unstubAllGlobals());

	it("is OpenRouter with its model when the external model is in use", () => {
		expect(
			importProviderFor("EXTERNAL", { ollama: "qwen2.5:7b", openRouter: "qwen/q" }),
		).toEqual({ name: "OPENROUTER", model: "qwen/q" });
	});

	it("is Ollama with its model for local reading", () => {
		expect(
			importProviderFor("LOCAL", { ollama: "qwen2.5:7b", openRouter: "qwen/q" }),
		).toEqual({ name: "OLLAMA", model: "qwen2.5:7b" });
	});

	it("keeps the provider and drops the model when the sidecar is silent", () => {
		expect(importProviderFor("EXTERNAL", null)).toEqual({
			name: "OPENROUTER",
			model: null,
		});
	});

	it("reads both models from the sidecar's health route", async () => {
		const fetchMock = vi.fn(async (_url: string) =>
			Response.json({ llm_model: "qwen2.5:7b", openrouter_model: "qwen/q" }),
		);
		vi.stubGlobal("fetch", fetchMock);
		expect(await readSidecarModels()).toEqual({
			ollama: "qwen2.5:7b",
			openRouter: "qwen/q",
		});
		expect(fetchMock.mock.calls[0]?.[0]).toBe("http://sidecar:8080/health");
	});

	it("gives null when the sidecar cannot be reached", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => {
				throw new Error("down");
			}),
		);
		expect(await readSidecarModels()).toBeNull();
	});
});
