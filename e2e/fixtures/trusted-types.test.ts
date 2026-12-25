import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const E2E = join(import.meta.dirname, "..");

const specs = readdirSync(E2E, { recursive: true, encoding: "utf8" }).filter(
	(file) => /\.(spec|setup)\.ts$/.test(file),
);

describe("the Trusted Types guard", () => {
	it("finds the specs", () => {
		expect(specs.length).toBeGreaterThan(40);
	});

	// A spec with Playwright's own `test` would run without the collector.
	it.each(specs)("is the `test` of %s", (file) => {
		const source = readFileSync(join(E2E, file), "utf8");
		const imports = [
			...source.matchAll(/import\s*\{([^}]*)\}\s*from\s*"([^"]+)"/g),
		]
			.filter((match) =>
				/(^|,)\s*test(\s+as\s+\w+)?\s*(,|$)/.test(match[1] ?? ""),
			)
			.map((match) => match[2]);
		expect(imports.length, "imports `test`").toBeGreaterThan(0);
		for (const from of imports)
			expect(from).toMatch(/fixtures\/(sealed-guard|trusted-types)$/);
	});
});
