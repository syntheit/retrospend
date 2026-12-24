/**
 * credential.ts is the only module that hashes or checks a password: nothing
 * else in the app, its scripts, its fixtures or its tests reaches better-auth's
 * hash functions. A pg test may replace them with counters (`vi.mock`).
 */
import { readFileSync } from "node:fs";
import { relative } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { scanSources, withoutComments } from "~/test/source-scan";
import { REPO_ROOT } from "~/test/uiRules/paths";

// The scan reads every source file.
vi.setConfig({ testTimeout: 60_000 });

const OWNER = "src/server/services/auth/credential.ts";
/** The owner, its own test and this file. */
const EXCLUDE = /\/services\/auth\/credential(-owner\.test|\.test)?\.ts$/;

const MODULES = /["'](?:better-auth\/crypto|@better-auth\/utils[^"']*)["']/g;
/** An import that names only what has nothing to do with a password hash. */
const SAFE_IMPORT =
	/import\s*\{\s*(?:(?:makeSignature|symmetricEncrypt|symmetricDecrypt)\s*,?\s*)+\}\s*from\s*"better-auth\/crypto"/g;
/** A counter over the real module: the factory's own line and its two uses. */
const MOCK = /(?:vi\.mock\(|typeof import\()"better-auth\/crypto"/g;

/** How many times `text` reaches the modules in a way that could hash or check a password. */
function reaches(text: string, test: boolean): number {
	const count = (pattern: RegExp) => text.match(pattern)?.length ?? 0;
	return count(MODULES) - count(SAFE_IMPORT) - (test ? count(MOCK) : 0);
}

describe("one owner of the password hash", () => {
	it("nothing outside credential.ts imports better-auth's hash functions", () => {
		const files = scanSources({
			roots: ["src", "scripts", "e2e", "packages", "apps"],
			include: /\.(ts|tsx|mjs|js)$/,
			exclude: EXCLUDE,
		});
		// The walk found the files that import the module for other reasons.
		expect(files.some((f) => f.endsWith("protection-keys/two-factor.ts"))).toBe(
			true,
		);
		const found = files.filter(
			(file) =>
				reaches(
					withoutComments(readFileSync(file, "utf8")),
					file.endsWith(".test.ts"),
				) !== 0,
		);
		expect(found.map((f) => relative(REPO_ROOT, f))).toEqual([]);
	});

	it("sees every way in", () => {
		const owner = readFileSync(`${REPO_ROOT}/${OWNER}`, "utf8");
		expect(reaches(owner, false)).toBe(1);
		for (const text of [
			'import { hashPassword } from "better-auth/crypto";',
			'import { makeSignature, verifyPassword as v } from "better-auth/crypto";',
			'import * as c from "better-auth/crypto";',
			'const { hashPassword } = await import("better-auth/crypto");',
			'import { hashPassword } from "@better-auth/utils/password";',
			'vi.mock("better-auth/crypto", () => ({}));',
		])
			expect(reaches(text, false), text).toBe(1);
		expect(
			reaches('import { makeSignature } from "better-auth/crypto";', false),
		).toBe(0);
	});
});
