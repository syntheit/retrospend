/**
 * What a protected account may reach is decided for tRPC and for v1 by one list
 * each (src/server/api/protection), and walk.test.ts tries every entry. A
 * `route.ts` of its own stands beside both. This finds those by searching, so a
 * new one fails here until somebody says how it treats a protected account. That
 * a refusal is called does not prove what it stops: the tests next to each
 * guarded route do.
 */
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { expect, it } from "vitest";
import { scanSources, withoutCommentsAndStrings } from "./source-scan";
import { REPO_ROOT } from "./uiRules/paths";

/** They refuse a protected account themselves. */
const GUARDED = [
	"src/app/api/import/process/route.ts",
	"src/app/api/upload/account-icon/route.ts",
	"src/app/api/upload/project-image/route.ts",
];

const PUBLIC = "the same for everybody, says nothing of an account";
const EXEMPT: Record<string, string> = {
	"src/app/api/trpc/[trpc]/route.ts": "tRPC, whose list walk.test.ts walks",
	"src/app/api/v1/[...path]/route.ts": "v1, whose list walk.test.ts walks",
	"src/app/api/auth/[...all]/route.ts":
		"signs in and out; what it may change of a password, password-writes.pg.test.ts tries",
	"src/app/api/internal/webhooks/route.ts":
		"a scheduler's call, with its secret; the worker leaves protected accounts out (background-jobs.test.ts)",
	"src/app/api/images/[...path]/route.ts":
		"serves files of the picture folders by a path nobody can guess; turning on deletes the account's",
	"src/app/api/upload/avatar/route.ts":
		"the picture other people see beside the name, which stays readable by design",
	"src/app/api/admin/feedback/[id]/screenshot/route.ts":
		"what a person sent to the admins themselves",
	"src/app/(site)/docs/api/openapi.json/route.ts": PUBLIC,
	"src/app/.well-known/apple-app-site-association/route.ts": PUBLIC,
	"src/app/.well-known/assetlinks.json/route.ts": PUBLIC,
	"src/app/.well-known/security.txt/route.ts": PUBLIC,
};

it("every route file refuses a protected account, or says why it need not", () => {
	const found = scanSources({
		roots: ["src/app"],
		include: /\/route\.(ts|tsx|js|mjs)$/,
	}).map((path) => relative(REPO_ROOT, path));
	expect(found.sort()).toEqual([...GUARDED, ...Object.keys(EXEMPT)].sort());
	for (const file of GUARDED) {
		const code = withoutCommentsAndStrings(
			readFileSync(join(REPO_ROOT, file), "utf8"),
		);
		expect(code, file).toMatch(/= refuseProtected\(session\.user\);\s*if \(/);
	}
});
