/**
 * Background jobs never read or write a protected account's ledger. This finds
 * the jobs by searching, so a new one fails here until somebody says how it
 * treats a protected account: as guarded, naming the file that asks for the
 * state, or as exempt with the reason. That a guard is asked does not prove
 * what it stops: the P22 tests next to each guarded job do.
 *
 * What counts as a job: a timer, work scheduled for after a response or left
 * running behind one, everything the server loads at boot, the endpoints a
 * scheduler calls, the container's start, and what the Go sidecar runs. It is
 * a search of the source, so work started in another way is not found.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	scanSources,
	withoutComments,
	withoutCommentsAndStrings,
} from "./source-scan";
import { REPO_ROOT } from "./uiRules/paths";

const S = "src/server/services";
const read = (file: string) => readFileSync(join(REPO_ROOT, file), "utf8");

/** Each job that works on ledgers, with the file that asks for the state. */
const GUARDED: Record<string, string> = {
	[`${S}/recurring-auto-post.ts`]: `${S}/recurring-auto-post.ts`,
	[`${S}/payments/auto-finalize.ts`]: `${S}/payments/auto-finalize.ts`,
	[`${S}/import-queue.service.ts`]: `${S}/import/job-selects.ts`,
	[`${S}/api-v1/exports.ts`]: `${S}/api-v1/export-run.ts`,
	[`${S}/push/worker.ts`]: `${S}/push/recurring.ts`,
	[`${S}/webhooks/worker.ts`]: `${S}/webhooks/worker.ts`,
	"src/app/api/internal/webhooks/route.ts": `${S}/webhooks/worker.ts`,
	"src/app/api/import/process/route.ts": "src/app/api/import/process/route.ts",
};
const ASKS = /\b(?:isProtectedNow|unprotectedAmong|refuseProtected)\s*\(/;

const DEADLINE = "a deadline or a pause of one call, starts no work";
const NOTICE =
	"mails or writes a notice about the shared or account change of the request, reads no ledger";

const EXEMPT: Record<string, string> = {
	"src/server/api/routers/invite.ts": DEADLINE,
	"src/server/api/routers/system.ts": DEADLINE,
	"src/server/api/trpc.ts": DEADLINE,
	[`${S}/integration.service.ts`]: DEADLINE,
	[`${S}/webhooks/send.ts`]: DEADLINE,
	[`${S}/webhooks/ssrf.ts`]: DEADLINE,
	"src/server/api/routers/auth.ts": NOTICE,
	"src/server/api/routers/billingPeriod.ts": NOTICE,
	"src/server/api/routers/entry.ts": NOTICE,
	"src/server/api/routers/money-pair.ts": NOTICE,
	[`${S}/api-v1/corrections.ts`]: NOTICE,
	[`${S}/api-v1/shared-expenses.ts`]: NOTICE,
	[`${S}/shared-expenses/settlement-notices.ts`]: NOTICE,
	[`${S}/shared-expenses/settlement-square-up.ts`]: NOTICE,
	[`${S}/shared-expenses/settlement.service.ts`]: NOTICE,
	[`${S}/auth/reset-request.ts`]: NOTICE,
	[`${S}/profile.service.ts`]: NOTICE,
	[`${S}/project/members.service.ts`]: NOTICE,
	[`${S}/shadow-profile.service.ts`]: NOTICE,
	[`${S}/audit.service.ts`]: "writes the log entry of the request it follows",
	[`${S}/events/notify.ts`]: "wakes the push and webhook workers sooner",
	[`${S}/webhooks/pool.ts`]: "runs the attempts of the two workers",
	[`${S}/api-v1/export-sweep.ts`]:
		"deletes expired export files, reads their ids and paths",
	[`${S}/api-v1/retention-sweep.ts`]:
		"deletes old support data and sync tombstones, and clears import files nothing reads anymore",
	[`${S}/api-v1/rate-limit.service.ts`]: "deletes old rate limit counters",
	[`${S}/keys/data-key.service.ts`]: "makes a missing text key, reads no row",
	"src/server/crypto/field-open.ts": "makes a missing text key, reads no row",
	"src/server/better-auth/config.ts":
		"gives a new account the shared rows it had as a guest",
};

/** What the server loads at boot, besides the jobs above. */
const BOOT: Record<string, string> = {
	"src/server/crypto/master-key.ts": "checks a setting",
	[`${S}/keys/master-canary.service.ts`]: "checks the master key on key rows",
	[`${S}/keys/floor.ts`]: "checks settings and key rows",
	[`${S}/keys/field-encryption-start.ts`]:
		"checks key rows, and hashes the address of a contact that has no hash yet",
	[`${S}/sync/restore.ts`]:
		"after a restore only: lists every row's id in the sync log, reads no amount or text",
};

/** What the sidecar's main and importer may call and serve. */
const SIDECAR: Record<string, string> = {
	"tasks.SyncExchangeRates": "public exchange rates",
	"tasks.Heartbeat": "one status row",
	"tasks.RunBackups": "copies the whole database to a file as it is",
	"tasks.IsBackupRunning": "a flag in memory",
	"tasks.GetBackupStatus": "backup files on disk",
	"tasks.RunDataRetentionCleanup":
		"old logs, tokens and links, and the shared rows of guests who left",
	"/sync-rates": "starts SyncExchangeRates",
	"/backups": "answers GetBackupStatus",
	"/backups/run": "starts RunBackups",
	"/cleanup/run": "starts RunDataRetentionCleanup",
	"/process":
		"reads the file it is sent, by the import queue and route, which refuse first",
	"/health": "answers that it is up",
};
/** Every table the sidecar's SQL names. None holds a personal ledger row. */
const SIDECAR_TABLES = [
	"audit_log_entry",
	"event_log",
	"exchange_rate",
	"exchange_rate_favorite",
	"exchange_rate_history",
	"guest_session",
	"magic_link",
	"password_reset_token",
	"project_participant",
	"settlement",
	"shared_transaction",
	"split_participant",
	"system_status",
	"verification_token",
];

/** Where the bracket opened at `open` closes. */
function closing(code: string, open: number): number {
	let depth = 0;
	for (let i = open; i < code.length; i++) {
		if ("([{".includes(code[i] as string)) depth++;
		else if (")]}".includes(code[i] as string) && --depth === 0) return i;
	}
	return code.length;
}

/** A call made as a statement of its own whose promise is only chained on. */
function leavesPromise(code: string): boolean {
	for (const m of code.matchAll(/[;{}]\s*([A-Za-z_$][\w$.]*)\s*\(/g)) {
		if (/^(?:if|for|while|switch|catch|function)$/.test(m[1] as string))
			continue;
		const end = closing(code, m.index + m[0].length - 1) + 1;
		if (/^\s*\.\s*(?:then|catch|finally)\s*\(/.test(code.slice(end, end + 80)))
			return true;
	}
	return false;
}

const startsWork = (code: string): boolean =>
	/(?<![.\w])(?:setInterval|setImmediate|setTimeout)\s*\(/.test(code) ||
	/import\s*\{[^}]*\bafter\b[^}]*\}\s*from/.test(code) ||
	/[;{})>]\s*void\s+[A-Za-z_$(]/.test(code) ||
	leavesPromise(code);

const relative = (file: string) => file.slice(REPO_ROOT.length + 1);

function serverJobs(): string[] {
	const files = scanSources({
		roots: ["src/server", "src/app/api"],
		include: /\.tsx?$/,
		exclude: /\.test\.tsx?$|__tests__|test-support|test-utils|fixtures/,
	}).map(relative);
	return [...files, "src/instrumentation.ts", "src/proxy.ts"].filter(
		(file) =>
			file.startsWith("src/app/api/internal/") ||
			startsWork(withoutCommentsAndStrings(read(file))),
	);
}

const sidecarFiles = () =>
	scanSources({ roots: ["sidecar"], include: /\.go$/, exclude: /_test\.go$/ })
		.map(relative)
		.sort();

describe("background jobs and protection", () => {
	it("P22: every job the server starts is listed, as guarded or as exempt", () => {
		expect(serverJobs().sort()).toEqual(
			[...Object.keys(GUARDED), ...Object.keys(EXEMPT)].sort(),
		);
	});

	it.each(Object.entries(GUARDED))(
		"P22: %s asks for the protection state in %s",
		(job, guard) => {
			expect(withoutCommentsAndStrings(read(guard))).toMatch(ASKS);
			if (guard !== job) {
				const name = guard.slice(guard.lastIndexOf("/") + 1, -".ts".length);
				expect(read(job)).toMatch(new RegExp(`from "[^"]*/${name}"`));
			}
		},
	);

	it("P22: everything loaded at boot is a listed job or a listed check", () => {
		const loaded = [
			...withoutComments(read("src/instrumentation.ts")).matchAll(
				/import\(\s*"~\/([^"]+)"/g,
			),
		].map((m) => `src/${m[1]}.ts`);
		expect(loaded.length).toBeGreaterThan(5);
		const jobs = { ...GUARDED, ...EXEMPT };
		expect(loaded.filter((file) => !(file in jobs)).sort()).toEqual(
			Object.keys(BOOT).sort(),
		);
	});

	it("P22: the container's start runs the migrations and nothing else on the database", () => {
		// What a migration changes is settled in that migration's own review.
		const runs = [
			...read("docker-entrypoint.sh").matchAll(/\$\(node (\S+ \S+)\)/g),
		].map((m) => m[1]);
		expect(runs).toEqual([
			"scripts/db-owner/cli.mjs prepare",
			"scripts/db-owner/cli.mjs app-exec",
		]);
	});

	it("P22: every task and endpoint of the sidecar is listed, and its SQL names no personal table", () => {
		const schema = new Set(
			[...read("prisma/schema.prisma").matchAll(/@@map\("([^"]+)"\)/g)].map(
				(m) => m[1],
			),
		);
		const found = new Set<string>();
		const tables = new Set<string>();
		for (const file of sidecarFiles()) {
			const code = withoutComments(read(file));
			if (!file.startsWith("sidecar/tasks/"))
				for (const m of code.matchAll(/\btasks\.\w+(?=\()/g)) found.add(m[0]);
			for (const m of code.matchAll(/\bHandleFunc\("([^"]+)"/g))
				found.add(m[1] as string);
			for (const sql of code.matchAll(/`[^`]*`/g))
				for (const m of sql[0].matchAll(
					/\b(?:FROM|JOIN|UPDATE|INTO)\s+"?([a-z_]+)"?(?![\w.(])/g,
				))
					tables.add(m[1] as string);
		}
		expect([...found].sort()).toEqual(Object.keys(SIDECAR).sort());
		expect([...tables].filter((t) => schema.has(t)).sort()).toEqual(
			SIDECAR_TABLES,
		);
	});
});
