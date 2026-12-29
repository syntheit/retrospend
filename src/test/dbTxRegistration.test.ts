// Catches: a script or service registering its own client with db-tx.ts. The
// guard in userTransaction refuses any client db.ts did not build, because a
// bare PrismaClient has no sealing extension and would copy ciphertext as text
// or write plaintext. `registerClient` makes any object pass that guard, and
// `allowUnregisteredClientsForTests` switches it off, so each may be named only
// where listed here, with the reason. The lists are written by hand, not read
// from the code they guard (AGENTS.md 6.8). The scan covers every source root,
// scripts and apps included, and fails on a stale entry too.
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { scanSources, withoutComments } from "./source-scan";
import { REPO_ROOT } from "./uiRules/paths";

const REGISTER_CLIENT: Record<string, string> = {
	"src/server/db-tx.ts": "defines it",
	"src/server/db-core.ts":
		"registers the global and scoped clients it builds on the sealing extension",
	"packages/device-server/src/stubs/db.ts":
		"the phone's bundle: registers the in-memory database of the run in progress, whose rows are open text",
	"src/server/db-tx.test.ts": "registers fake clients to unit-test the guard",
	"src/server/services/__tests__/category-name-index.pg.test.ts":
		"wraps a real test client to force an index race through userTransaction",
	"src/test/device-db/device-side.ts":
		"registers the phone's client in its own copy of the modules; it reaches no database",
};

const ALLOW_UNREGISTERED: Record<string, string> = {
	"src/server/db-tx.ts": "defines it",
	"src/test/unit-env.ts": "unit tests pass fake clients; the pg suite refuses",
	"src/server/db-tx.test.ts": "tests both the allowed and the refused state",
};

const AS_OWNER: Record<string, string> = {
	"src/server/db-tx.ts": "defines it",
	"src/server/services/api-v1/export-drop.ts":
		"lists the files of the caller's dropped jobs for deletion, which the app role may not touch",
	"src/server/services/api-v1/export-run.ts":
		"takes the finished file off the deletion list, which the app role may not touch",
	"src/server/services/protection/commit.ts":
		"locks the credential of the caller who proved it, which the app role may not read",
	"src/server/services/protection/hold-unprotected.ts":
		"reads the state under a lock, which the app role may not read",
	"src/server/services/protection/staging.ts":
		"reads the state under a lock, which the app role may not read",
	"src/server/services/protection/turn-off.ts":
		"sets the state, deletes the vault and links shared rows by the caller's own membership",
	"src/server/services/vault/empty.ts":
		"locks the caller's own state and key set, and deletes the caller's own vault once the state says OFF, which the app role may not do",
	"src/server/services/protection/turn-on.ts":
		"locks and deletes the rows it digested, and sets the state, which the app role may not touch",
};

const files = scanSources({
	roots: ["src", "scripts", "e2e", "prisma", "packages", "apps"],
	include: /\.(tsx?|mjs|cjs|js)$/,
}).map((file) => relative(REPO_ROOT, file));

const namers = (identifier: RegExp) =>
	files
		.filter((file) =>
			identifier.test(
				withoutComments(readFileSync(join(REPO_ROOT, file), "utf8")),
			),
		)
		.sort();

describe("db-tx registration", () => {
	it("registers a client only in the listed files", () => {
		expect(namers(/\bregisterClient\b/)).toEqual(
			Object.keys(REGISTER_CLIENT).sort(),
		);
	});

	it("lets unregistered clients through only in the listed files", () => {
		expect(namers(/\ballowUnregisteredClientsForTests\b/)).toEqual(
			Object.keys(ALLOW_UNREGISTERED).sort(),
		);
	});

	it("leaves row-level security inside a user transaction only in the listed files", () => {
		expect(
			namers(/\bwithOwnerRole\b/).filter((file) => !file.endsWith(".test.ts")),
		).toEqual(Object.keys(AS_OWNER).sort());
	});

	// A namespace import or a re-export names neither identifier, and would
	// reach both.
	it("never imports db-tx as a namespace or re-exports it", () => {
		expect(
			namers(
				/(?:import\s*\*\s*as\s+\w+|export\s*\*(?:\s*as\s+\w+)?)\s*from\s*["'][^"']*\/db-tx["']/,
			),
		).toEqual([]);
	});

	it("scans a non-trivial set of files", () => {
		expect(files.length).toBeGreaterThan(500);
		expect(files).toContain("src/server/db-tx.ts");
	});
});
