/**
 * A protected account's export is never built or stored: refused before the
 * claim, and again after the build, with `protected_account` in `error`.
 * An export job finishes by id (the file name is user text, sealed under its
 * row id, so no updateMany): a job deleted while its file
 * was built leaves no row and no file; a live one ends READY with its name.
 * A file is on the deletion list from before it is written until its row names
 * it, so a crash in between leaves nothing on disk for good.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { sweepPendingFiles } from "~/server/services/protection/pending-files";
import { holdLock } from "~/test/locks";
import { adminDb, createTestUser, fixtureDb } from "~/test/pg-harness";
import { endsWithProtectionOff } from "~/test/protected-accounts";
import { runExportJob } from "./export-run";

endsWithProtectionOff();

const storage = vi.hoisted(() => ({
	/** What happens while the file is being stored. */
	onPut: undefined as undefined | ((path: string) => Promise<unknown>),
	removed: [] as string[],
	puts: [] as string[],
}));

// The real state read, with a hook that runs just before it.
const watch = vi.hoisted(() => ({
	before: undefined as undefined | ((userId: string) => Promise<void>),
}));
vi.mock("~/server/services/protection/now", async (importOriginal) => {
	const real =
		await importOriginal<typeof import("~/server/services/protection/now")>();
	return {
		isProtectedNow: async (userId: string) => {
			await watch.before?.(userId);
			return real.isProtectedNow(userId);
		},
	};
});

vi.mock("~/server/export-storage", () => ({
	newExportPath: (userId: string, jobId: string) => `${userId}/${jobId}/file`,
	putExport: async (path: string) => {
		storage.puts.push(path);
		await storage.onPut?.(path);
	},
	removeExport: async (path: string) => {
		storage.removed.push(path);
	},
}));

beforeEach(() => {
	storage.onPut = undefined;
	storage.removed = [];
	storage.puts = [];
	watch.before = undefined;
});

const MIN = 60_000;

/** What is on the deletion list of a job's files. */
const listed = (jobId: string) =>
	adminDb.pendingFile.findMany({ where: { path: { contains: jobId } } });

async function queuedJob() {
	const { user } = await createTestUser();
	const job = await fixtureDb.exportJob.create({
		data: {
			userId: user.id,
			kind: "data",
			params: {},
			timeZone: "UTC",
			expiresAt: new Date(Date.now() + 3_600_000),
		},
	});
	return { userId: user.id, jobId: job.id };
}

describe("runExportJob", () => {
	it("marks a live job READY with its file name", async () => {
		const { userId, jobId } = await queuedJob();
		await runExportJob(jobId, userId);
		const job = await fixtureDb.exportJob.findUniqueOrThrow({
			where: { id: jobId },
		});
		expect(job.status).toBe("READY");
		expect(job.fileName).toMatch(/\.zip$/);
		expect(storage.removed).toEqual([]);
	});

	it("removes the file of a job deleted while it ran", async () => {
		const { userId, jobId } = await queuedJob();
		storage.onPut = () =>
			adminDb.exportJob.deleteMany({ where: { id: jobId } });
		await runExportJob(jobId, userId);
		expect(
			await fixtureDb.exportJob.findUnique({ where: { id: jobId } }),
		).toBeNull();
		expect(storage.removed).toEqual([`${userId}/${jobId}/file`]);
		expect(await listed(jobId)).toEqual([]);
	});

	it("a crash after the file is written leaves it on the deletion list, and the sweep deletes it", async () => {
		const { userId, jobId } = await queuedJob();
		const file = `${userId}/${jobId}/file`;
		let die: (reason: Error) => void = () => {};
		const written = new Promise<void>((isWritten) => {
			// The process stops here: nothing after the write runs.
			storage.onPut = () =>
				new Promise((_, reject) => {
					die = reject;
					isWritten();
				});
		});
		const run = runExportJob(jobId, userId);
		await written;
		const [entry] = await listed(jobId);
		expect(entry).toMatchObject({ store: "export", path: file });
		// Not before its row had the time to name it.
		await sweepPendingFiles(new Date(Date.now() + 30 * MIN));
		expect(storage.removed).toEqual([]);
		await sweepPendingFiles(new Date(Date.now() + 61 * MIN));
		expect(storage.removed).toEqual([file]);
		expect(await listed(jobId)).toEqual([]);
		die(new Error("the test ends"));
		await run;
	});

	it("a file that a job names is off the list, and no sweep takes it", async () => {
		const { userId, jobId } = await queuedJob();
		await runExportJob(jobId, userId);
		expect(storage.puts).toEqual([`${userId}/${jobId}/file`]);
		expect(await listed(jobId)).toEqual([]);
		await sweepPendingFiles(new Date(Date.now() + 61 * MIN));
		expect(storage.removed).toEqual([]);
	});

	it("a file that could not be stored whole is deleted, and the job fails", async () => {
		const { userId, jobId } = await queuedJob();
		storage.onPut = async () => {
			throw new Error("no space left");
		};
		await runExportJob(jobId, userId);
		expect(storage.removed).toEqual([`${userId}/${jobId}/file`]);
		expect(
			await fixtureDb.exportJob.findUniqueOrThrow({ where: { id: jobId } }),
		).toMatchObject({ status: "FAILED", storagePath: null });
	});

	it("a job never names a file the sweep took first", async () => {
		const { userId, jobId } = await queuedJob();
		storage.onPut = () => sweepPendingFiles(new Date(Date.now() + 61 * MIN));
		await runExportJob(jobId, userId);
		expect(storage.removed).toEqual([`${userId}/${jobId}/file`]);
		expect(
			await fixtureDb.exportJob.findUniqueOrThrow({ where: { id: jobId } }),
		).toMatchObject({ status: "FAILED", storagePath: null });
	});

	it("an export that ends while a turn-on commits waits for it, is refused and leaves no file", async () => {
		const { userId, jobId } = await queuedJob();
		const file = `${userId}/${jobId}/file`;
		// The turn-on (turn-on.ts): it holds the account, has looked for files
		// before this one was named, and now deletes the jobs.
		await holdLock(
			(tx) =>
				tx.$queryRaw`SELECT 1 FROM "user" WHERE "id" = ${userId} FOR NO KEY UPDATE`,
			async (tx) => {
				expect(storage.puts).toEqual([file]);
				await tx.exportJob.deleteMany({ where: { userId } });
				await tx.user.update({
					where: { id: userId },
					data: { protectionState: "ON" },
				});
			},
			() => runExportJob(jobId, userId),
		);
		expect(storage.removed).toEqual([file]);
		expect(await listed(jobId)).toEqual([]);
		expect(await adminDb.exportJob.count({ where: { userId } })).toBe(0);
	});

	it("says why when protection is on by the time the file is named", async () => {
		const { userId, jobId } = await queuedJob();
		storage.onPut = () =>
			adminDb.user.update({
				where: { id: userId },
				data: { protectionState: "ON" },
			});
		await runExportJob(jobId, userId);
		expect(storage.removed).toEqual([`${userId}/${jobId}/file`]);
		expect(
			await fixtureDb.exportJob.findUniqueOrThrow({ where: { id: jobId } }),
		).toMatchObject({
			status: "FAILED",
			error: "protected_account",
			storagePath: null,
		});
	});

	it("P22: refuses a job queued while unprotected once protection is on: not claimed, no file", async () => {
		const { userId, jobId } = await queuedJob();
		await adminDb.user.update({
			where: { id: userId },
			data: { protectionState: "ON" },
		});
		await runExportJob(jobId, userId);
		const job = await fixtureDb.exportJob.findUniqueOrThrow({
			where: { id: jobId },
		});
		expect(job).toMatchObject({
			status: "FAILED",
			error: "protected_account",
			startedAt: null,
			storagePath: null,
		});
		expect(storage.puts).toEqual([]);
	});

	it("P22: stores no file when protection turns on while the export is built", async () => {
		const { userId, jobId } = await queuedJob();
		// Reads: before the claim, then after the build, before the file is stored.
		let reads = 0;
		watch.before = async () => {
			if (++reads === 2)
				await adminDb.user.update({
					where: { id: userId },
					data: { protectionState: "ON" },
				});
		};
		await runExportJob(jobId, userId);
		const job = await fixtureDb.exportJob.findUniqueOrThrow({
			where: { id: jobId },
		});
		expect(job).toMatchObject({
			status: "FAILED",
			error: "protected_account",
			storagePath: null,
		});
		expect(job.startedAt).not.toBeNull();
		expect(storage.puts).toEqual([]);
	});
});
