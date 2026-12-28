/**
 * Postgres ends a connection idle inside a transaction after
 * IDLE_IN_TRANSACTION_TIMEOUT_MS. Prisma's own transaction timeout bounds how
 * long any interactive transaction lives, so every explicit one has to stay
 * below that limit: raising one past it would let Postgres kill a transaction
 * that is still working.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import {
	IDLE_IN_TRANSACTION_TIMEOUT_MS,
	LONGEST_TRANSACTION_MS,
} from "~/server/db-pool-config";
import { WRITE_TIMEOUT_MS } from "~/server/db-tx";
import { MOVE_TIMEOUT_MS } from "~/server/services/envelope/legacy-lazy";
import { LEGACY_MIGRATE_TIMEOUT_MS } from "~/server/services/envelope/legacy-migrate.batch";
import { IMPORT_TIMEOUT_MS } from "~/server/services/import/runner";
import { PREVIEW_TIMEOUT_MS } from "~/server/services/preview";
import { COMMIT_TIMEOUT_MS } from "~/server/services/protection/commit";
import { ROW_WAIT_TIMEOUT_MS } from "~/server/services/protection/held-rows";
import { TABLE_TIMEOUT_MS } from "~/server/services/protection/statistics";
import { PUSH_FAN_OUT_TIMEOUT_MS } from "~/server/services/push/fanout";
import { VAULT_WRITE_TIMEOUT_MS } from "~/server/services/vault/vault-api.service";
import { FAN_OUT_TIMEOUT_MS } from "~/server/services/webhooks/fanout";

/** Every constant a transaction names as its `timeout:`; the scan below finds one missing here. */
const TRANSACTION_TIMEOUTS: Record<string, number> = {
	COMMIT_TIMEOUT_MS,
	IMPORT_TIMEOUT_MS,
	LEGACY_MIGRATE_TIMEOUT_MS,
	MOVE_TIMEOUT_MS,
	FAN_OUT_TIMEOUT_MS,
	PUSH_FAN_OUT_TIMEOUT_MS,
	PREVIEW_TIMEOUT_MS,
	ROW_WAIT_TIMEOUT_MS,
	TABLE_TIMEOUT_MS,
	VAULT_WRITE_TIMEOUT_MS,
	WRITE_TIMEOUT_MS,
};

/** Files whose large `timeout:` is an HTTP request's, not a transaction's. */
const HTTP_TIMEOUT_FILES = new Set([
	"src/server/services/admin-backup.ts",
	"src/server/services/exchange-rate.service.ts",
]);

function sourceFiles(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) return sourceFiles(path);
		return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)
			? [path]
			: [];
	});
}

/** Every `timeout:` written in the source that matches, outside the HTTP files. */
function timeoutsWritten(value: RegExp): { path: string; value: string }[] {
	const root = join(__dirname, "..", "..", "..");
	return sourceFiles(join(root, "src")).flatMap((file) => {
		const path = relative(root, file);
		if (HTTP_TIMEOUT_FILES.has(path)) return [];
		return [...readFileSync(file, "utf8").matchAll(value)].map((match) => ({
			path,
			value: match[1] ?? "",
		}));
	});
}

describe("interactive transaction timeouts", () => {
	it("the longest one allowed is below the idle in transaction timeout", () => {
		expect(LONGEST_TRANSACTION_MS).toBeLessThan(IDLE_IN_TRANSACTION_TIMEOUT_MS);
	});

	for (const [name, ms] of Object.entries(TRANSACTION_TIMEOUTS)) {
		it(`${name} is at most the longest one allowed`, () => {
			expect(ms).toBeLessThanOrEqual(LONGEST_TRANSACTION_MS);
		});
	}

	it("every named timeout in the source is one of those checked above", () => {
		const named = timeoutsWritten(/\btimeout: *([A-Z][A-Z0-9_]*)\b/g);
		expect(new Set(named.map((t) => t.value))).toEqual(
			new Set(Object.keys(TRANSACTION_TIMEOUTS)),
		);
	});

	it("no source file writes a number at or above the limit", () => {
		const offenders = timeoutsWritten(/timeout: *([0-9_]+)\b/g).filter(
			(t) =>
				Number(t.value.replaceAll("_", "")) >= IDLE_IN_TRANSACTION_TIMEOUT_MS,
		);
		expect(offenders).toEqual([]);
	});
});
