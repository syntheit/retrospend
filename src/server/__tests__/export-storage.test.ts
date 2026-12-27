import { existsSync, mkdtempSync, readdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

// /api/images serves UPLOAD_DIR to anyone without signing in, and an export is
// a person's whole ledger: it must not be written when EXPORT_DIR lies inside.

const dirs = vi.hoisted(() => ({ UPLOAD_DIR: "", EXPORT_DIR: "" }));
vi.mock("~/env", () => ({ env: dirs }));
const base = realpathSync(mkdtempSync(join(tmpdir(), "export-storage-")));
const uploads = join(base, "uploads");
const { exportExists, newExportPath, openExport, putExport, removeExport } =
	await import("~/server/export-storage");

it.each([
	["the upload folder itself", uploads],
	["a folder in it", join(uploads, "exports")],
	["a way round into it", join(uploads, "..", "uploads", "x")],
	["a name that only looks like the way out", join(uploads, "..exports")],
])("nothing is written, read or deleted in %s", async (_, dir) => {
	Object.assign(dirs, { UPLOAD_DIR: uploads, EXPORT_DIR: dir });
	const path = newExportPath("u1", "job");
	for (const act of [
		() => putExport(path, Buffer.from("ledger")),
		() => openExport(path),
		() => exportExists(path),
		() => removeExport(path),
	])
		await expect(act()).rejects.toThrow("must not be inside UPLOAD_DIR");
	expect(existsSync(uploads)).toBe(false);
	expect(readdirSync(base)).toEqual([]);
});

it.each([
	["beside it", join(base, "exports")],
	["beside it, with a name that begins the same", `${uploads}-exports`],
])("a folder %s is fine", async (_, dir) => {
	Object.assign(dirs, { UPLOAD_DIR: uploads, EXPORT_DIR: dir });
	const path = newExportPath("u1", "job");
	await putExport(path, Buffer.from("ledger"));
	expect(await exportExists(path)).toBe(true);
	expect(await (await openExport(path)).text()).toBe("ledger");
	await removeExport(path);
	expect(await exportExists(path)).toBe(false);
});
