import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { describe, expect, it } from "vitest";

// The Docker build type-checks the whole web tree, tests too, without apps/
// (.dockerignore). A file there that imports from the native app is green
// everywhere else and breaks the image.
const ROOT = join(import.meta.dirname, "../..");
const IMPORT = /\b(?:from|import|require)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/g;

const files = execFileSync(
	"git",
	["ls-files", "--cached", "--others", "--exclude-standard"],
	{ cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 26 },
)
	.split("\n")
	.filter((f) => /\.[cm]?[jt]sx?$/.test(f) && !f.startsWith("apps/"));

describe("the web image's build context", () => {
	it("leaves the native app out", () => {
		expect(readFileSync(join(ROOT, ".dockerignore"), "utf8")).toMatch(
			/^apps$/m,
		);
	});

	it("holds every file the web tree imports", () => {
		expect(files.length).toBeGreaterThan(1000);
		const outside = files.flatMap((file) => {
			let source: string;
			try {
				source = readFileSync(join(ROOT, file), "utf8");
			} catch {
				return []; // deleted, not yet staged
			}
			return [...source.matchAll(IMPORT)]
				.map((m) => relative(ROOT, join(ROOT, dirname(file), m[1] ?? "")))
				.filter((target) => target.startsWith("apps/"))
				.map((target) => `${file} imports ${target}`);
		});
		expect(outside).toEqual([]);
	});
});
