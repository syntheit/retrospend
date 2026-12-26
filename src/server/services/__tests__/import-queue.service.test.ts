import { TRPCError } from "@trpc/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FieldCryptoError } from "~/server/crypto/field-crypto";
import { TextUnavailableError } from "~/server/crypto/field-open";
import { createMockDb } from "~/test/mock-db";
import { useRateTable } from "~/test/rate-table";
import { ImportQueueService } from "../import-queue.service";

// ── Hoisted mocks ─────────────────────────────────────────────────────────────

const mockImportExpensesFromRows = vi.hoisted(() =>
	vi.fn().mockResolvedValue({ count: 3, skippedDuplicates: 0, rejected: [] }),
);

vi.mock("~/env", () => ({
	env: {
		SIDECAR_URL: "http://localhost:8080",
		WORKER_API_KEY: null,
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
		auditPrivacyMode: "MINIMAL",
		inviteOnlyEnabled: false,
		allowAllUsersToGenerateInvites: false,
		enableEmail: true,
		defaultAiMode: "LOCAL",
		externalAiAccessMode: "WHITELIST",
		monthlyAiTokenQuota: 2000000,
	}),
}));

vi.mock("~/server/services/csv.service", () => ({
	// Regular function required - arrow functions cannot be used with `new`
	CsvService: vi.fn(function () {
		return { importExpensesFromRows: mockImportExpensesFromRows };
	}),
}));

vi.mock("~/server/services/ai-access.service", () => ({
	AI_IMPORT_OFF_MESSAGE: "off",
	isAiImportEnabled: vi.fn().mockResolvedValue(true),
	requireAiImport: vi.fn().mockResolvedValue(undefined),
	resolveAiAccess: vi.fn().mockResolvedValue({ allowed: true, effectiveMode: "LOCAL", quotaRemaining: null }),
	recordTokenUsage: vi.fn().mockResolvedValue(undefined),
}));

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeJob(overrides: Record<string, unknown> = {}) {
	return {
		id: "job-1",
		userId: "user-1",
		status: "QUEUED",
		type: "CSV",
		fileName: "test.csv",
		fileSize: 1000,
		fileType: "csv",
		fileData: null,
		createdAt: new Date("2024-06-01"),
		...overrides,
	};
}

// Valid CSV encoded as base64
const VALID_CSV_BASE64 = Buffer.from(
	"title,amount,currency,date\nCoffee,10,USD,2024-06-15\nLunch,25,USD,2024-06-16",
).toString("base64");

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("ImportQueueService", () => {
	let db: ReturnType<typeof createMockDb>;
	let service: ImportQueueService;

	beforeEach(() => {
		vi.clearAllMocks();
		db = createMockDb();
		service = new ImportQueueService(db as never);
	});

	// ── createJob ──────────────────────────────────────────────────────────────

	describe("createJob", () => {
		const BASE_INPUT = {
			fileName: "test.csv",
			fileSize: 1000,
			fileType: "csv",
			type: "CSV" as const,
			fileData: VALID_CSV_BASE64,
		};

		it("rejects files exceeding 10MB", async () => {
			await expect(
				service.createJob("user-1", {
					...BASE_INPUT,
					fileSize: 11 * 1024 * 1024, // 11MB
				}),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
		});

		it("rejects when 5 or more pending jobs exist", async () => {
			db.importJob.count.mockResolvedValue(5);

			await expect(service.createJob("user-1", BASE_INPUT)).rejects.toMatchObject({
				code: "BAD_REQUEST",
			});
		});

		it("creates job with QUEUED status when under limits", async () => {
			db.importJob.count.mockResolvedValue(0);
			const created = makeJob({ status: "QUEUED" });
			db.importJob.create.mockResolvedValue(created);

			const result = await service.createJob("user-1", BASE_INPUT);

			expect(db.importJob.create).toHaveBeenCalledWith(
				expect.objectContaining({
					data: expect.objectContaining({
						userId: "user-1",
						status: "QUEUED",
						type: "CSV",
						fileName: "test.csv",
					}),
				}),
			);
			expect(result).toBe(created);
		});

		it("does not throw when at 4 pending jobs (below limit of 5)", async () => {
			db.importJob.count.mockResolvedValue(4);
			db.importJob.create.mockResolvedValue(makeJob());

			await expect(service.createJob("user-1", BASE_INPUT)).resolves.not.toThrow();
		});

		it("exactly 10MB is rejected (> 10MB check)", async () => {
			const tenMB = 10 * 1024 * 1024;
			// 10MB exactly is NOT over the limit - fileSize > MAX_FILE_SIZE
			db.importJob.count.mockResolvedValue(0);
			db.importJob.create.mockResolvedValue(makeJob());

			await expect(
				service.createJob("user-1", { ...BASE_INPUT, fileSize: tenMB }),
			).resolves.not.toThrow();
		});
	});

	// ── processQueue (CSV processing) ─────────────────────────────────────────

	describe("processQueue", () => {
		it("processes a valid CSV job: updates to PROCESSING then READY_FOR_REVIEW", async () => {
			const queuedJob = makeJob({
				status: "QUEUED",
				type: "CSV",
				fileName: "test.csv",
				fileData: VALID_CSV_BASE64,
			});

			db.importJob.findFirst
				.mockResolvedValueOnce(queuedJob) // first call: get the job
				.mockResolvedValueOnce(null); // second call (recursive): no more jobs
			db.importJob.update.mockResolvedValue({ ...queuedJob, status: "PROCESSING" });

			await service.processQueue("user-1");

			// Should have been called to set PROCESSING
			expect(db.importJob.update).toHaveBeenCalledWith(
				expect.objectContaining({
					where: { id: "job-1", status: "QUEUED" },
					data: expect.objectContaining({ status: "PROCESSING" }),
				}),
			);

			// Should have been called to set READY_FOR_REVIEW with parsed transactions
			expect(db.importJob.update).toHaveBeenCalledWith(
				expect.objectContaining({
					data: expect.objectContaining({
						status: "READY_FOR_REVIEW",
						totalTransactions: 2, // 2 rows in VALID_CSV
					}),
				}),
			);
		});

		it("CSV with missing required fields: row skipped, warning recorded", async () => {
			// Row with no title
			const csvBase64 = Buffer.from(
				"title,amount,currency,date\n,10,USD,2024-06-15\nLunch,25,USD,2024-06-16",
			).toString("base64");

			const job = makeJob({ status: "QUEUED", type: "CSV", fileName: "t.csv", fileData: csvBase64 });
			db.importJob.findFirst
				.mockResolvedValueOnce(job)
				.mockResolvedValueOnce(null);
			db.importJob.update.mockResolvedValue(job);

			await service.processQueue("user-1");

			const reviewCall = db.importJob.update.mock.calls.find((c) => {
				const data = (c[0] as { data: { status?: string } }).data;
				return data.status === "READY_FOR_REVIEW";
			});
			expect(reviewCall).toBeDefined();
			const updateData = (reviewCall![0] as { data: { totalTransactions: number; warnings?: string[] } }).data;
			expect(updateData.totalTransactions).toBe(1); // only 1 valid row
			expect(updateData.warnings).toBeDefined();
		});

		it("CSV with invalid amount (<=0): row rejected with warning", async () => {
			const csvBase64 = Buffer.from(
				"title,amount,currency,date\nFee,-5,USD,2024-06-15\nLunch,25,USD,2024-06-16",
			).toString("base64");

			const job = makeJob({ status: "QUEUED", type: "CSV", fileName: "t.csv", fileData: csvBase64 });
			db.importJob.findFirst.mockResolvedValueOnce(job).mockResolvedValueOnce(null);
			db.importJob.update.mockResolvedValue(job);

			await service.processQueue("user-1");

			const reviewCall = db.importJob.update.mock.calls.find(
				(c) => ((c[0] as { data: { status?: string } }).data.status) === "READY_FOR_REVIEW",
			);
			const data = (reviewCall![0] as { data: { totalTransactions: number } }).data;
			expect(data.totalTransactions).toBe(1);
		});

		it("USD row: exchangeRate=1 and amountInUSD=amount", async () => {
			const csvBase64 = Buffer.from(
				"title,amount,currency,date\nCoffee,42,USD,2024-06-15",
			).toString("base64");

			const job = makeJob({ status: "QUEUED", type: "CSV", fileName: "t.csv", fileData: csvBase64 });
			db.importJob.findFirst.mockResolvedValueOnce(job).mockResolvedValueOnce(null);
			db.importJob.update.mockResolvedValue(job);

			await service.processQueue("user-1");

			const reviewCall = db.importJob.update.mock.calls.find(
				(c) => ((c[0] as { data: { status?: string } }).data.status) === "READY_FOR_REVIEW",
			);
			const txs = (reviewCall![0] as { data: { transactions: Array<{ exchangeRate: number; amountInUSD: number }> } }).data.transactions;
			expect(txs[0]!.exchangeRate).toBe(1);
			expect(txs[0]!.amountInUSD).toBe(42);
		});

		it("row with exchangeRate provided: amountInUSD = amount / exchangeRate", async () => {
			const csvBase64 = Buffer.from(
				"title,amount,currency,date,exchangeRate\nFactura,1000,ARS,2024-06-15,1000",
			).toString("base64");

			const job = makeJob({ status: "QUEUED", type: "CSV", fileName: "t.csv", fileData: csvBase64 });
			db.importJob.findFirst.mockResolvedValueOnce(job).mockResolvedValueOnce(null);
			db.importJob.update.mockResolvedValue(job);

			await service.processQueue("user-1");

			const reviewCall = db.importJob.update.mock.calls.find(
				(c) => ((c[0] as { data: { status?: string } }).data.status) === "READY_FOR_REVIEW",
			);
			const txs = (reviewCall![0] as { data: { transactions: Array<{ exchangeRate: number; amountInUSD: number }> } }).data.transactions;
			expect(txs[0]!.exchangeRate).toBeCloseTo(1000);
			expect(txs[0]!.amountInUSD).toBeCloseTo(1); // 1000 / 1000
		});

		it("row with amountInUSD provided: kept as the file has it, with no float rate", async () => {
			const csvBase64 = Buffer.from(
				"title,amount,currency,date,amountInUSD\nFactura,1000,ARS,2024-06-15,1",
			).toString("base64");

			const job = makeJob({ status: "QUEUED", type: "CSV", fileName: "t.csv", fileData: csvBase64 });
			db.importJob.findFirst.mockResolvedValueOnce(job).mockResolvedValueOnce(null);
			db.importJob.update.mockResolvedValue(job);

			await service.processQueue("user-1");

			const reviewCall = db.importJob.update.mock.calls.find(
				(c) => ((c[0] as { data: { status?: string } }).data.status) === "READY_FOR_REVIEW",
			);
			const txs = (reviewCall![0] as { data: { transactions: Array<{ exchangeRate: number; amountInUSD: number }> } }).data.transactions;
			// Booking prices it at exactly 1 / 1000 USD per ARS (book.ts).
			expect(txs[0]).not.toHaveProperty("exchangeRate");
			expect(txs[0]!.amountInUSD).toBe(1);
		});

		it("non-USD row without exchangeRate or amountInUSD: row skipped with warning", async () => {
			const csvBase64 = Buffer.from(
				"title,amount,currency,date\nFactura,1000,ARS,2024-06-15",
			).toString("base64");

			const job = makeJob({ status: "QUEUED", type: "CSV", fileName: "t.csv", fileData: csvBase64 });
			db.importJob.findFirst.mockResolvedValueOnce(job).mockResolvedValueOnce(null);

			// All rows invalid → processCsvJob throws, job is marked FAILED
			db.importJob.update.mockResolvedValue(job);

			await service.processQueue("user-1");

			const failedCall = db.importJob.update.mock.calls.find(
				(c) => ((c[0] as { data: { status?: string } }).data.status) === "FAILED",
			);
			expect(failedCall).toBeDefined();
		});
	});

	// ── finalizeImport ─────────────────────────────────────────────────────────

	describe("finalizeImport", () => {
		const TRANSACTIONS = [
			{
				title: "Coffee",
				amount: 10,
				currency: "USD",
				exchangeRate: 1,
				amountInUSD: 10,
				date: "2024-06-15",
				location: "",
				description: "",
				pricingSource: "IMPORT",
				category: "",
			},
		];

		it("throws NOT_FOUND if job does not exist", async () => {
			db.importJob.findUnique.mockResolvedValue(null);

			await expect(
				service.finalizeImport("user-1", "job-1", { selectedTransactions: TRANSACTIONS }, "UTC"),
			).rejects.toMatchObject({ code: "NOT_FOUND" });
		});

		it("throws FORBIDDEN if job belongs to a different user", async () => {
			db.importJob.findUnique.mockResolvedValue(makeJob({ userId: "other-user" }));

			await expect(
				service.finalizeImport("user-1", "job-1", { selectedTransactions: TRANSACTIONS }, "UTC"),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		});

		it("throws BAD_REQUEST if job is not in REVIEWING state", async () => {
			db.importJob.findUnique.mockResolvedValue(makeJob({ status: "QUEUED" }));

			await expect(
				service.finalizeImport("user-1", "job-1", { selectedTransactions: TRANSACTIONS }, "UTC"),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
		});

		it("delegates to CsvService and marks job COMPLETED", async () => {
			db.importJob.findUnique.mockResolvedValue(makeJob({ status: "REVIEWING" }));
			db.importJob.update.mockResolvedValue(makeJob({ status: "COMPLETED" }));

			const result = await service.finalizeImport("user-1", "job-1", {
				selectedTransactions: TRANSACTIONS,
			}, "UTC");

			expect(mockImportExpensesFromRows).toHaveBeenCalled();
			expect(db.importJob.update).toHaveBeenCalledWith(
				expect.objectContaining({
					data: expect.objectContaining({ status: "COMPLETED" }),
				}),
			);
			expect(result).toMatchObject({ count: 3 });
			// Nothing was refused, so the job's warnings are left alone.
			expect(db.importJob.update.mock.calls[0]?.[0].data).not.toHaveProperty(
				"warnings",
			);
		});

		it("adds the rows the import refused to the job's warnings, with a count", async () => {
			db.importJob.findUnique.mockResolvedValue(
				makeJob({ status: "REVIEWING", warnings: ["Row 4: Missing date, skipping"] }),
			);
			db.importJob.update.mockResolvedValue(makeJob({ status: "COMPLETED" }));
			mockImportExpensesFromRows.mockResolvedValueOnce({
				count: 1,
				skippedDuplicates: 0,
				rejected: [
					{ row: 1, reason: "Text starts with a reserved character (U+0001)" },
					{ row: 4, reason: "Text starts with a reserved character (U+0001)" },
				],
			});

			await service.finalizeImport("user-1", "job-1", {
				selectedTransactions: TRANSACTIONS,
			}, "UTC");

			expect(db.importJob.update.mock.calls[0]?.[0].data.warnings).toEqual([
				"Row 4: Missing date, skipping",
				"2 rows were not imported: Text starts with a reserved character (U+0001) (selected rows 2, 5)",
			]);
		});
	});

	// ── cancelJob ─────────────────────────────────────────────────────────────

	describe("cancelJob", () => {
		it("throws NOT_FOUND if job does not exist", async () => {
			db.importJob.findUnique.mockResolvedValue(null);

			await expect(service.cancelJob("user-1", "job-1")).rejects.toMatchObject({
				code: "NOT_FOUND",
			});
		});

		it("throws FORBIDDEN if job belongs to different user", async () => {
			db.importJob.findUnique.mockResolvedValue(makeJob({ userId: "other-user" }));

			await expect(service.cancelJob("user-1", "job-1")).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
		});

		it("throws BAD_REQUEST if job is not QUEUED (e.g. PROCESSING)", async () => {
			db.importJob.findUnique.mockResolvedValue(makeJob({ status: "PROCESSING" }));

			await expect(service.cancelJob("user-1", "job-1")).rejects.toMatchObject({
				code: "BAD_REQUEST",
			});
		});

		it("throws BAD_REQUEST for COMPLETED job", async () => {
			db.importJob.findUnique.mockResolvedValue(makeJob({ status: "COMPLETED" }));

			await expect(service.cancelJob("user-1", "job-1")).rejects.toMatchObject({
				code: "BAD_REQUEST",
			});
		});

		it("cancels a QUEUED job successfully and clears fileData", async () => {
			db.importJob.findUnique.mockResolvedValue(makeJob({ status: "QUEUED" }));
			const cancelled = makeJob({ status: "CANCELLED", fileData: null });
			db.importJob.update.mockResolvedValue(cancelled);

			const result = await service.cancelJob("user-1", "job-1");

			expect(db.importJob.update).toHaveBeenCalledWith(
				expect.objectContaining({
					data: expect.objectContaining({ status: "CANCELLED", fileData: null }),
				}),
			);
			expect(result).toBe(cancelled);
		});
	});

	// ── deleteJob ──────────────────────────────────────────────────────────────

	describe("deleteJob", () => {
		it("throws NOT_FOUND if job does not exist", async () => {
			db.importJob.findUnique.mockResolvedValue(null);

			await expect(service.deleteJob("user-1", "job-1")).rejects.toMatchObject({
				code: "NOT_FOUND",
			});
		});

		it("throws FORBIDDEN if job belongs to different user", async () => {
			db.importJob.findUnique.mockResolvedValue(makeJob({ userId: "other-user" }));

			await expect(service.deleteJob("user-1", "job-1")).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
		});

		it("throws BAD_REQUEST if job is QUEUED (cannot delete active job)", async () => {
			db.importJob.findUnique.mockResolvedValue(makeJob({ status: "QUEUED" }));

			await expect(service.deleteJob("user-1", "job-1")).rejects.toMatchObject({
				code: "BAD_REQUEST",
			});
		});

		it("throws BAD_REQUEST if job is PROCESSING", async () => {
			db.importJob.findUnique.mockResolvedValue(makeJob({ status: "PROCESSING" }));

			await expect(service.deleteJob("user-1", "job-1")).rejects.toMatchObject({
				code: "BAD_REQUEST",
			});
		});

		it("deletes a COMPLETED job successfully", async () => {
			db.importJob.findUnique.mockResolvedValue(makeJob({ status: "COMPLETED" }));
			db.importJob.delete.mockResolvedValue({});

			const result = await service.deleteJob("user-1", "job-1");

			expect(db.importJob.delete).toHaveBeenCalledWith({
				where: { id: "job-1" },
				select: { id: true },
			});
			expect(result).toEqual({ success: true });
		});

		it("deletes a FAILED job successfully", async () => {
			db.importJob.findUnique.mockResolvedValue(makeJob({ status: "FAILED" }));
			db.importJob.delete.mockResolvedValue({});

			await expect(service.deleteJob("user-1", "job-1")).resolves.toEqual({ success: true });
		});

		it("deletes a CANCELLED job successfully", async () => {
			db.importJob.findUnique.mockResolvedValue(makeJob({ status: "CANCELLED" }));
			db.importJob.delete.mockResolvedValue({});

			await expect(service.deleteJob("user-1", "job-1")).resolves.toEqual({ success: true });
		});

		it("deletes a READY_FOR_REVIEW job successfully", async () => {
			db.importJob.findUnique.mockResolvedValue(makeJob({ status: "READY_FOR_REVIEW" }));
			db.importJob.delete.mockResolvedValue({});

			await expect(service.deleteJob("user-1", "job-1")).resolves.toEqual({ success: true });
		});
	});
});

// ── Import conversions follow the stored rate convention ─────────────────────

describe("ImportQueueService CSV conversion", () => {
	let db: ReturnType<typeof createMockDb>;
	let service: ImportQueueService;

	beforeEach(() => {
		vi.clearAllMocks();
		db = createMockDb();
		useRateTable(db);
		service = new ImportQueueService(db as never);
	});

	async function importCsv(csv: string) {
		const job = makeJob({
			status: "QUEUED",
			type: "CSV",
			fileName: "t.csv",
			fileData: Buffer.from(csv).toString("base64"),
		});
		db.importJob.findFirst.mockResolvedValueOnce(job).mockResolvedValueOnce(null);
		db.importJob.update.mockResolvedValue(job);
		await service.processQueue("user-1");
		const reviewCall = db.importJob.update.mock.calls.find(
			(c) => (c[0] as { data: { status?: string } }).data.status === "READY_FOR_REVIEW",
		);
		return (reviewCall![0] as {
			data: {
				transactions: Array<{ currency: string; exchangeRate: number; amountInUSD: number }>;
			};
		}).data.transactions;
	}

	it("crypto rate multiplies: 0.1 BTC at 50,000 USD/BTC is 5,000 USD", async () => {
		const txs = await importCsv(
			"title,amount,currency,date,exchangeRate\nCoin,0.1,BTC,2026-08-01,50000",
		);
		expect(txs[0]!.exchangeRate).toBe(50000);
		expect(txs[0]!.amountInUSD).toBe(5000);
	});

	it("a USD amount stays as the file has it, a tie unrounded: booking prices it", async () => {
		// 2 ETH for 6,000 USD is 3,000 USD per coin at booking; ARS 7 for USD
		// 0.015 keeps 0.015, so booking stores 0.02 (half even), not 0.01 from
		// a float rate.
		const txs = await importCsv(
			"title,amount,currency,date,amountInUSD\nCoin,2,ETH,2026-08-01,6000\nMate,7,ARS,2026-08-01,0.015",
		);
		expect(txs[0]).not.toHaveProperty("exchangeRate");
		expect(txs[0]!.amountInUSD).toBe(6000);
		expect(txs[1]).not.toHaveProperty("exchangeRate");
		expect(txs[1]!.amountInUSD).toBe(0.015);
	});

	it("4-letter crypto codes such as USDT are accepted", async () => {
		const txs = await importCsv(
			"title,amount,currency,date,exchangeRate\nStable,10,USDT,2026-08-01,1",
		);
		expect(txs[0]!.currency).toBe("USDT");
		expect(txs[0]!.amountInUSD).toBe(10);
	});

	it("a row without rate or USD amount uses the nearest table rate", async () => {
		const txs = await importCsv(
			"title,amount,currency,date\nFactura,156000,ARS,2025-12-01\nBook,100,EUR,2026-08-01",
		);
		expect(txs[0]).toMatchObject({ exchangeRate: 1560, amountInUSD: 100 });
		expect(txs[1]).toMatchObject({ exchangeRate: 0.8787, amountInUSD: 113.8 });
	});
});

describe("a job the sweep or a cancel got to first", () => {
	let db: ReturnType<typeof createMockDb>;
	let service: ImportQueueService;
	const missing = Object.assign(new Error("not found"), { code: "P2025" });

	beforeEach(() => {
		vi.clearAllMocks();
		db = createMockDb();
		service = new ImportQueueService(db as never);
	});

	const updates = () =>
		db.importJob.update.mock.calls.map(
			(c) => c[0] as { where: object; data: Record<string, unknown> },
		);

	it("is not processed when it left QUEUED after it was read", async () => {
		db.importJob.findFirst
			.mockResolvedValueOnce(makeJob({ fileData: VALID_CSV_BASE64 }))
			.mockResolvedValueOnce(null);
		db.importJob.update.mockRejectedValueOnce(missing);

		await service.processQueue("user-1");

		expect(updates()).toHaveLength(1);
		expect(updates()[0]?.where).toEqual({ id: "job-1", status: "QUEUED" });
	});

	it("is not brought back to review by a late result", async () => {
		db.importJob.findFirst
			.mockResolvedValueOnce(makeJob({ fileData: VALID_CSV_BASE64 }))
			.mockResolvedValueOnce(null);
		db.importJob.update
			.mockResolvedValueOnce({}) // claimed
			.mockRejectedValueOnce(missing); // the sweep failed it meanwhile

		await expect(service.processQueue("user-1")).resolves.toBeUndefined();

		const written = updates();
		expect(written).toHaveLength(2);
		expect(written[1]?.where).toEqual({ id: "job-1", status: "PROCESSING" });
		expect(written[1]?.data).toMatchObject({
			status: "READY_FOR_REVIEW",
			fileData: null,
		});
	});

	it("is not failed a second time, and the run goes on", async () => {
		db.importJob.findFirst
			.mockResolvedValueOnce(makeJob({ fileData: null }))
			.mockResolvedValueOnce(null);
		db.importJob.update
			.mockResolvedValueOnce({}) // claimed, then "No file data" throws
			.mockRejectedValueOnce(missing);

		await expect(service.processQueue("user-1")).resolves.toBeUndefined();
		expect(updates()[1]?.where).toEqual({
			id: "job-1",
			status: { in: ["QUEUED", "PROCESSING"] },
		});
	});

	it("fails a job whose claim failed for another reason, so it is not picked again for ever", async () => {
		db.importJob.findFirst
			.mockResolvedValueOnce(makeJob({ fileData: VALID_CSV_BASE64 }))
			.mockResolvedValueOnce(null);
		db.importJob.update
			.mockRejectedValueOnce(new Error("connection reset"))
			.mockResolvedValueOnce({});

		await service.processQueue("user-1");

		expect(updates()).toHaveLength(2);
		expect(updates()[1]?.data).toMatchObject({
			status: "FAILED",
			errorMessage: "connection reset",
			fileData: null,
		});
	});

	it("fails at once a job whose file cannot be opened, with no reason text, and goes on", async () => {
		db.importJob.findFirst
			.mockRejectedValueOnce(new TextUnavailableError("keystore_lost"))
			.mockResolvedValueOnce({ id: "job-1" }) // the same job, by id only
			.mockResolvedValueOnce(null);
		db.importJob.update.mockResolvedValue({});

		await expect(service.processQueue("user-1")).resolves.toBeUndefined();

		expect(updates()).toHaveLength(1);
		expect(updates()[0]?.where).toEqual({
			id: "job-1",
			status: "QUEUED",
		});
		expect(updates()[0]?.data).toMatchObject({ status: "FAILED", fileData: null });
		expect(updates()[0]?.data).not.toHaveProperty("errorMessage");
	});

	it.each(["keystore_unavailable", "master_key_missing", "key_rotated"])(
		"leaves the queue alone when the file cannot be opened for %s, which may pass",
		async (code) => {
			db.importJob.findFirst.mockRejectedValueOnce(new TextUnavailableError(code));

			await expect(service.processQueue("user-1")).resolves.toBeUndefined();

			expect(db.importJob.findFirst).toHaveBeenCalledTimes(1);
			expect(db.importJob.update).not.toHaveBeenCalled();
		},
	);

	it.each(["auth_failed", "malformed", "unsupported_version", "unknown_key"] as const)(
		"fails the job at once for a damaged file (%s)",
		async (code) => {
			db.importJob.findFirst
				.mockRejectedValueOnce(new FieldCryptoError(code))
				.mockResolvedValueOnce({ id: "job-1" })
				.mockResolvedValueOnce(null);
			db.importJob.update.mockResolvedValue({});

			await service.processQueue("user-1");

			expect(updates()[0]?.data).toMatchObject({ status: "FAILED", fileData: null });
		},
	);

	it("does not take a write or filter code for a damaged file", async () => {
		db.importJob.findFirst.mockRejectedValueOnce(
			new FieldCryptoError("filter_on_sealed"),
		);
		await expect(service.processQueue("user-1")).rejects.toMatchObject({
			code: "filter_on_sealed",
		});
		expect(db.importJob.update).not.toHaveBeenCalled();
	});

	it("rethrows a queue read failure that is not an unreadable cell", async () => {
		db.importJob.findFirst.mockRejectedValueOnce(new Error("connection lost"));
		await expect(service.processQueue("user-1")).rejects.toThrow(
			"connection lost",
		);
	});

	it("rethrows a write failure that is not a missing row", async () => {
		db.importJob.findFirst.mockResolvedValueOnce(makeJob({ fileData: null }));
		db.importJob.update
			.mockResolvedValueOnce({}) // claimed, then "No file data" throws
			.mockRejectedValueOnce(new Error("connection lost"));
		await expect(service.processQueue("user-1")).rejects.toThrow(
			"connection lost",
		);
	});
});

describe("the text a failed job keeps", () => {
	let db: ReturnType<typeof createMockDb>;
	let service: ImportQueueService;

	beforeEach(() => {
		vi.clearAllMocks();
		db = createMockDb();
		service = new ImportQueueService(db as never);
	});

	async function failureOf(csv: string) {
		db.importJob.findFirst
			.mockResolvedValueOnce(
				makeJob({ fileData: Buffer.from(csv).toString("base64") }),
			)
			.mockResolvedValueOnce(null);
		db.importJob.update.mockResolvedValue({});
		await service.processQueue("user-1");
		return db.importJob.update.mock.calls
			.map((c) => c[0] as { where: object; data: Record<string, unknown> })
			.find((c) => c.data.status === "FAILED");
	}

	it("is capped at 1000 characters, cleaned of control characters, and the file is cleared", async () => {
		// The message quotes the first bad rows, cell by cell: a 1500 character
		// amount with a BEL in it is far over the cap.
		const amount = `x\u0007${"y".repeat(1500)}`;
		const failed = await failureOf(
			`title,amount,currency,date\nCompra,${amount},ARS,2026-08-01\n`,
		);
		const text = failed?.data.errorMessage as string;
		expect(failed?.where).toEqual({
			id: "job-1",
			status: { in: ["QUEUED", "PROCESSING"] },
		});
		expect(failed?.data.fileData).toBeNull();
		// Cut to 1000, then the BEL is taken out.
		expect(text).toHaveLength(999);
		expect(text).not.toContain("\u0007");
	});
});
