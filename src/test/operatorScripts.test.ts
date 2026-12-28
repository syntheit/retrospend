// An operator's script runs in the app's container with the superuser's
// database URL in its environment. Run as the app's own user, code in the app
// could read it from /proc (door 9 of the review of 2026-12-27). So the
// scripts stop there (scripts/not-as-app.ts), and every command that is
// written down runs them as root. Both lists come from the tree.
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { isAppUser } from "../../scripts/not-as-app";
import { scanSources, withoutComments } from "./source-scan";
import { REPO_ROOT } from "./uiRules/paths";

const OPENS_THE_DATABASE =
	/from "(?:(?:\.\.\/)+src\/|~\/)server\/(?:db|prisma-client)"|from "pg"|new PrismaClient/;

describe("scripts for an operator", () => {
	it("stop as the app's user, before anything else, when they open the database", () => {
		const scripts = scanSources({
			roots: ["scripts", "prisma/scripts"],
			include: /\.ts$/,
			exclude: /\.test\.|not-as-app/,
		})
			.map((path) => ({
				name: relative(REPO_ROOT, path),
				code: withoutComments(readFileSync(path, "utf8")),
			}))
			.filter(({ code }) => OPENS_THE_DATABASE.test(code));
		expect(scripts.map((s) => s.name)).toContain(
			"scripts/one-time-password.ts",
		);
		expect(scripts.length).toBeGreaterThan(10);
		for (const { name, code } of scripts)
			expect(code.match(/^import .*$/m)?.[0], name).toMatch(
				/^import "\.\/not-as-app";$|^import "\.\.\/\.\.\/scripts\/not-as-app";$/,
			);
	});

	it("are written down as run by root", () => {
		const files = scanSources({
			roots: ["docs", "scripts", "prisma"],
			include:
				/\/docs\/[^/]+\.md$|\/(?:scripts|prisma)\/.*\.(?:ts|mjs|sh|sql|md)$/,
		})
			.map((path) => relative(REPO_ROOT, path))
			.filter((file) =>
				/docker (compose )?exec.*tsx/.test(
					readFileSync(join(REPO_ROOT, file), "utf8"),
				),
			);
		expect(files).toContain("docs/self-hosting.md");
		for (const file of files)
			for (const command of readFileSync(
				join(REPO_ROOT, file),
				"utf8",
			).matchAll(/docker (?:compose )?exec(?! \.\.\.)[^\n`]*tsx/g))
				expect(command[0], file).toContain(" -u root ");
	});

	it("know the app's user by what the image gives it: the build, not /app", () => {
		const image = (path: string) => (path.endsWith(".next") ? 1001 : 0);
		expect(isAppUser("/app", 1001, image)).toBe(true);
		expect(isAppUser("/app", 0, image)).toBe(false);
		// A checkout: everything is one person's, or there is no build.
		expect(isAppUser("/repo", 1000, () => 1000)).toBe(false);
		expect(isAppUser("/repo", 1000, () => undefined)).toBe(false);
	});
});
