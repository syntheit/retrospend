// Catches: a SQL function with no version for the phone, or one whose twin
// lost or gained a function. A phone runs the server's services with every
// `X.sql.ts` replaced by the `X.device.ts` beside it.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { REPO_ROOT } from "../uiRules/paths";
import { sqlFiles, twinOf } from "./device-side";

// latest-rates.sql.ts reads the global client; nothing here runs a query.
vi.mock("~/server/db", () => ({ db: {} }));

const functionsOf = async (file: string) => {
	const module: Record<string, unknown> = await import(
		/* @vite-ignore */ join(REPO_ROOT, file)
	);
	return Object.keys(module)
		.filter((name) => typeof module[name] === "function")
		.sort();
};

describe("SQL files and their twins", () => {
	it("finds them", () => {
		expect(sqlFiles()).toContain("src/server/db.sql.ts");
		expect(sqlFiles().length).toBeGreaterThan(5);
	});

	for (const sql of sqlFiles())
		it(`${sql} has a twin with the same functions`, async () => {
			const twin = twinOf(sql);
			expect(existsSync(join(REPO_ROOT, twin)), twin).toBe(true);
			expect(await functionsOf(twin)).toEqual(await functionsOf(sql));
		});
});
