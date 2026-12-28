/**
 * Background jobs never read or write a protected account's ledger. This finds
 * the jobs by searching, so a new one fails here until somebody says how it
 * treats a protected account: as guarded, naming the file that asks for the
 * state, or as exempt with the reason. That a guard is asked does not prove
 * what it stops: the P22 tests next to each guarded job do.
 *
 * One job touches sealed records: after a database restore, sync/restore.ts
 * restamps their sync position so phones pull them again. It cannot open them and
 * changes nothing in them.
 *
 * What counts as a job: a timer or a queued tick, work scheduled for after a
 * response or left running behind one (`void`, a chain ending in `then`,
 * `catch` or `finally`, an async function called in place), everything the
 * server loads at boot, the endpoints a scheduler calls, the container's
 * start, and what the Go sidecar runs. It is a search of the source under
 * src/server, src/app/api, the instrumentation and the proxy, so work started
 * in another way is not found. In particular a bare `f();` that drops a
 * promise looks like any call, and no lint rule here refuses it (Biome's
 * noFloatingPromises is not enabled).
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
	[`${S}/api-v1/limiter.ts`]: DEADLINE,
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
	[`${S}/shared-expenses/transaction.service.ts`]: NOTICE,
	[`${S}/auth/reset-request.ts`]: NOTICE,
	[`${S}/profile.service.ts`]: NOTICE,
	[`${S}/project/members.service.ts`]: NOTICE,
	[`${S}/shadow-profile.service.ts`]: NOTICE,
	[`${S}/payments/auto-finalize.ts`]:
		"confirms payments, which are shared data, and reads no personal row of a protected payee (protected-shared.pg.test.ts)",
	[`${S}/audit.service.ts`]: "writes the log entry of the request it follows",
	[`${S}/events/notify.ts`]: "wakes the push and webhook workers sooner",
	[`${S}/webhooks/pool.ts`]: "runs the attempts of the two workers",
	[`${S}/api-v1/export-sweep.ts`]:
		"deletes expired export files, reads their ids and paths",
	[`${S}/api-v1/retention-sweep.ts`]:
		"deletes old support data and sync tombstones, and clears import files nothing reads anymore",
	[`${S}/api-v1/rate-limit.service.ts`]: "deletes old rate limit counters",
	[`${S}/protection/digest.ts`]:
		"lets other requests in while the switch the person asked for counts its rows",
	[`${S}/protection/turn-on.ts`]:
		"after its commit: has Postgres sample the tables again (statistics.ts), reads no row itself",
	[`${S}/keys/data-key.service.ts`]: "makes a missing text key, reads no row",
	"src/server/crypto/field-open.ts": "makes a missing text key, reads no row",
	"src/server/crypto/text-keys.ts":
		"loads a text key again without waiting, reads no ledger",
	[`${S}/keys/key-cache.ts`]:
		"notes how long to keep a key that is loading, reads no ledger",
	[`${S}/envelope/month-read.ts`]:
		"forgets a month view that failed, the caller awaits the view itself",
	"src/server/better-auth/config.ts":
		"gives a new account the shared rows it had as a guest",
};

/** What the server loads at boot, besides the jobs above. */
const BOOT: Record<string, string> = {
	"src/server/lib/peer-address.ts": "notes the address of each connection",
	"src/server/lib/client-address.ts": "checks a setting",
	"src/server/crypto/master-key.ts": "checks a setting",
	[`${S}/keys/master-canary.service.ts`]: "checks the master key on key rows",
	[`${S}/keys/floor.ts`]: "checks settings and key rows",
	[`${S}/keys/field-encryption-start.ts`]:
		"checks key rows, and hashes the address of a contact that has no hash yet",
	[`${S}/auth/old-rows.ts`]:
		"counts the accounts that still sign in with the typed password, and logs the number alone",
	[`${S}/sync/restore.ts`]:
		"after a restore only: lists every row's id in the sync log, and restamps every sealed record so phones pull it again, without opening or changing its content",
};

/** What the sidecar's main and importer may call and serve. */
const SIDECAR: Record<string, string> = {
	"tasks.SyncExchangeRates":
		"public exchange rates; counts favorites, and a deleted rate takes its favorites with it",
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
/**
 * Every table the sidecar's SQL names. One holds a person's own choices:
 * exchange_rate_favorite. SyncExchangeRates counts those rows to pick which
 * duplicate rate to keep, and deleting a rate cascades to them. The turn-on
 * commit seals a protected account's favorites and deletes the plain rows, and
 * the database refuses new ones, so the sidecar then has
 * none of theirs to count or delete. The shared records (split_participant,
 * shared_transaction, settlement, payment, fix_request, project_participant) are
 * only read, to see whether a guest who stayed away is still named.
 */
const SIDECAR_TABLES = [
	"audit_log_entry",
	"email_change_undo",
	"event_log",
	"exchange_rate",
	"exchange_rate_favorite",
	"exchange_rate_history",
	"fix_request",
	"guest_session",
	"magic_link",
	"password_reset_token",
	"payment",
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

/** Where a statement can begin, the branch of an `if` or a loop included. */
function statementStarts(code: string): number[] {
	const after = [...code.matchAll(/[;{}]|\belse\b/g)].map(
		(m) => m.index + m[0].length,
	);
	const branches = [...code.matchAll(/\b(?:if|for|while)\s*\(/g)].map(
		(m) => closing(code, m.index + m[0].length - 1) + 1,
	);
	return [0, ...after, ...branches];
}

const NOT_A_CALL =
	/^(?:return|await|yield|throw|if|for|while|switch|catch|function)$/;

/**
 * Whether the statement at `at` is a chain of calls that ends up in `then`,
 * `catch` or `finally` with nothing awaiting, returning or keeping it.
 */
function leavesPromise(code: string, at: number): boolean {
	const head = /\s*(?:new\s+)?([A-Za-z_$][\w$]*)/y;
	head.lastIndex = at;
	const first = head.exec(code)?.[1];
	if (!first || NOT_A_CALL.test(first)) return false;
	const step = /\s*(?:(?:\?\.|!)?([([])|[?!]?\.\s*([A-Za-z_$][\w$]*))/y;
	step.lastIndex = head.lastIndex;
	for (let m = step.exec(code); m; m = step.exec(code)) {
		if (m[1]) step.lastIndex = closing(code, step.lastIndex - 1) + 1;
		else if (
			/^(?:then|catch|finally)$/.test(m[2] as string) &&
			/^\s*\(/.test(code.slice(step.lastIndex, step.lastIndex + 80))
		)
			return true;
	}
	return false;
}

/** An async function called where it is written, not awaited. */
function leavesAsyncCall(code: string, at: number): boolean {
	const call = /\s*\(\s*async\b/y;
	call.lastIndex = at;
	return call.test(code);
}

const TIMER =
	/(?<![.\w])(?:(?:globalThis|global|window)\.)?(?:setInterval|setImmediate|setTimeout|queueMicrotask)\s*\(|\bprocess\.nextTick\s*\(/;

/** Whether `code`, with comments and strings blanked, starts work of its own. */
const startsWork = (code: string): boolean =>
	TIMER.test(code) ||
	/import\s*\{[^}]*\bafter\b[^}]*\}\s*from/.test(code) ||
	/(?:^|[;{})>]|\belse)\s*void\s+[A-Za-z_$(]/.test(code) ||
	statementStarts(code).some(
		(at) => leavesPromise(code, at) || leavesAsyncCall(code, at),
	);

/** The app's files that `code` imports when it runs, statically or not. */
const imported = (code: string): string[] =>
	[
		...code.matchAll(
			/(?:\bimport\s*\(\s*|^\s*import\s+(?!type\b)(?:[^"';]*?\bfrom\s*)?)"(?:~|\.)\/([^"]+)"/gm,
		),
	].map((m) => `src/${m[1]}.ts`);

/** The names the SQL in a Go source's strings reads or writes. */
function sqlTables(go: string): string[] {
	const literals = withoutComments(go).matchAll(
		/`[^`]*`|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g,
	);
	return [...literals].flatMap(([literal]) => {
		const sql = literal.replaceAll('\\"', '"');
		// A quoted string is often a log message: it counts only as SQL.
		const isSql =
			literal.startsWith("`") ||
			/\bDELETE\s+FROM\b|\bINSERT\s+INTO\b|\bUPDATE\s+"?\w+"?(?:\s+AS\s+\w+)?\s+SET\b|\bSELECT\b.*\bFROM\b/.test(
				sql,
			);
		if (!isSql) return [];
		return [
			...sql.matchAll(/\b(?:FROM|JOIN|UPDATE|INTO)\s+"?([a-z_]+)"?(?![\w.(])/g),
		].map((m) => m[1] as string);
	});
}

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
	it("finds the ways work is started or left running", () => {
		for (const code of [
			"setTimeout(f, 1);",
			"globalThis.setInterval(f, 1);",
			"globalThis.setTimeout(f, 1);",
			"globalThis.setImmediate(f);",
			"queueMicrotask(f);",
			"process.nextTick(f);",
			"void f();",
			"if (a) g();\nelse void f();",
			"if (a) f().catch(log);",
			"if (a(b)) g();\nelse f().then(h);",
			"new Service(db).run().catch(log);",
			"a();\n(async () => {\n\tawait f();\n})();",
		])
			expect(startsWork(code), code).toBe(true);
		for (const code of [
			"await f().catch(log);",
			"return f().catch(log);",
			"const x = f().catch(log);",
			"if (a) await f().catch(log);",
			"await new Service(db).run().catch(log);",
			"const x = await (async () => f())();",
			"timers.setTimeout(f);",
			"let done: () => void;",
		])
			expect(startsWork(code), code).toBe(false);
	});

	it("reads static and dynamic imports, not type ones", () => {
		const code = [
			'import { a } from "~/one";',
			'import "./two";',
			'import type { B } from "~/no";',
			'const c = await import(\n"~/three"\n);',
		].join("\n");
		expect(imported(code)).toEqual([
			"src/one.ts",
			"src/two.ts",
			"src/three.ts",
		]);
	});

	it("reads the tables of SQL in Go strings, not of log messages", () => {
		const go = [
			"db.Exec(ctx, `SELECT 1 FROM one JOIN two ON true`)",
			'db.Exec(ctx, "DELETE FROM three WHERE id = $1")',
			'db.Exec(ctx, "INSERT INTO \\"four\\" (id) VALUES ($1)")',
			'db.Exec(ctx, "UPDATE five AS f SET a = 1")',
			'db.Query(ctx, "SELECT id FROM six")',
			'log.Printf("failed to delete from seven: %v", err)',
			'log.Printf("UPDATE of the rates failed, read FROM cache")',
		].join("\n");
		expect(sqlTables(go)).toEqual([
			"one",
			"two",
			"three",
			"four",
			"five",
			"six",
		]);
	});

	it("P22: every job the source search finds is listed, as guarded or as exempt", () => {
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
		const loaded = imported(withoutComments(read("src/instrumentation.ts")));
		expect(loaded.length).toBeGreaterThan(5);
		const jobs = { ...GUARDED, ...EXEMPT };
		expect(loaded.filter((file) => !(file in jobs)).sort()).toEqual(
			Object.keys(BOOT).sort(),
		);
	});

	it("P22: the container's start script runs the migrations and nothing else on the database", () => {
		// Every command line of the script, so any program added to it fails
		// here. What a migration changes is settled in its own review.
		const lines = read("docker-entrypoint.sh")
			.split("\n")
			.map((line) => line.trim())
			.filter((line) => line && !line.startsWith("#"));
		expect(lines).toEqual([
			"set -e",
			'echo "Waiting for database to be ready..."',
			"while ! nc -z postgres 5432; do",
			'echo "Database not ready, waiting..."',
			"sleep 2",
			"done",
			'echo "Database is ready!"',
			"OWNER_DATABASE_URL=$(node scripts/db-owner/cli.mjs prepare)",
			'if [ -n "$OWNER_DATABASE_URL" ]; then',
			'export DATABASE_URL="$OWNER_DATABASE_URL"',
			"fi",
			"unset OWNER_DATABASE_URL",
			"unset POSTGRES_PASSWORD POSTGRES_USER DATABASE_OWNER_PASSWORD",
			"APP_EXEC=$(node scripts/db-owner/cli.mjs app-exec)",
			'echo "Starting application..."',
			'eval "$APP_EXEC"',
			"unset APP_EXEC",
			'exec "$@"',
		]);
	});

	it("P22: every task and endpoint of the sidecar is listed, and every table its SQL names", () => {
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
			for (const table of sqlTables(read(file))) tables.add(table);
		}
		expect([...found].sort()).toEqual(Object.keys(SIDECAR).sort());
		expect([...tables].filter((t) => schema.has(t)).sort()).toEqual(
			SIDECAR_TABLES,
		);
	});
});
