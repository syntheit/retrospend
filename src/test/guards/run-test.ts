// Runs one test file, or one title in it, and says what came of it. A run that
// fails without a failed test is told apart: it says nothing about a guard.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
	fileOf,
	type Kind,
	kindOf,
	type Outcome,
	type RunTest,
	titleOf,
} from "./runner";

/** Far more than the slowest file needs: without a guard a test may also hang. */
const LIMIT_MS = 15 * 60_000;

/** What vitest and jest both write with their json reporter. */
interface Report {
	testResults: {
		message?: string;
		assertionResults: { status: string; fullName: string }[];
	}[];
}

export function outcomeOfReport(report: Report): Outcome {
	const tests = report.testResults.flatMap((file) => file.assertionResults);
	const failed = tests.filter((t) => t.status === "failed");
	if (failed.length > 0)
		return { state: "red", failed: failed.map((t) => t.fullName.trim()) };
	const message = report.testResults.find((file) => file.message)?.message;
	if (message)
		return {
			state: "broken",
			why: `It did not load: ${message.slice(0, 600)}`,
		};
	return tests.some((t) => t.status === "passed")
		? { state: "green" }
		: { state: "broken", why: "No test has that title." };
}

/** The same from the lines of `go test -json`. */
export function outcomeOfGo(output: string): Outcome {
	const events = output.split("\n").flatMap((line) => {
		try {
			return [JSON.parse(line) as { Action?: string; Test?: string }];
		} catch {
			return [];
		}
	});
	const named = (action: string) =>
		events.flatMap((e) => (e.Action === action && e.Test ? [e.Test] : []));
	const failed = named("fail");
	if (failed.length > 0) return { state: "red", failed };
	if (events.some((e) => e.Action === "fail" || e.Action === "build-fail"))
		return {
			state: "broken",
			why: `It did not build: ${output.slice(0, 600)}`,
		};
	return named("pass").length > 0
		? { state: "green" }
		: { state: "broken", why: "No test ran: none has that name, or all skip." };
}

const plain = (title: string) => title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The process group of the test that runs now. */
let running: number | undefined;
/** Ends it with all its workers: they would outlive the runner. */
export function stopTest(): void {
	if (running !== undefined) process.kill(-running, "SIGKILL");
}

type Command = { cwd: string; command: string[] };
export function commandOf(test: string, report: string): Command {
	const [file, title] = [fileOf(test), titleOf(test)];
	const named = title ? ["-t", plain(title)] : [];
	const vitest = ["node_modules/.bin/vitest", "run", file];
	const json = ["--reporter=json", `--outputFile=${report}`, ...named];
	const of: Record<Kind, () => Command> = {
		unit: () => ({ cwd: ".", command: [...vitest, ...json] }),
		pg: () => ({
			cwd: ".",
			command: [...vitest, "--config", "vitest.pg.config.ts", ...json],
		}),
		phone: () => ({
			cwd: "apps/mobile",
			command: [
				...["node_modules/.bin/jest", "--forceExit", "--ci"],
				...["--runTestsByPath", file.slice("apps/mobile/".length)],
				...["--json", `--outputFile=${report}`, ...named],
			],
		}),
		go: () => ({
			cwd: dirname(file),
			command: [
				...["go", "test", "-json", "-count=1"],
				...(title ? ["-run", `^${plain(title)}$`] : []),
				".",
			],
		}),
	};
	return of[kindOf(test)]();
}

/**
 * Runs in the copy at `dir`. GUARDS_PG_PREFIX: words before each command that
 * uses Postgres, for a machine where such runs wait their turn.
 */
export function testRunner(dir: string): RunTest {
	const prefix = (process.env.GUARDS_PG_PREFIX ?? "")
		.split(" ")
		.filter(Boolean);
	return (test) =>
		new Promise((resolve) => {
			const report = join(dir, "guards-report.json");
			rmSync(report, { force: true });
			const { cwd, command } = commandOf(test, report);
			const [name = "", ...args] = [
				...(kindOf(test) === "pg" ? prefix : []),
				...command,
			];
			const child = spawn(name, args, {
				cwd: join(dir, cwd),
				env: { ...process.env, CI: "1", NO_COLOR: "1" },
				stdio: ["ignore", "pipe", "pipe"],
				// A process group of its own, so the workers go with it.
				detached: true,
			});
			running = child.pid;
			let output = "";
			const take = (chunk: Buffer) => {
				output = (output + chunk.toString()).slice(-4_000_000);
			};
			child.stdout.on("data", take);
			child.stderr.on("data", take);
			let late = false;
			const limit = setTimeout(() => {
				late = true;
				stopTest();
			}, LIMIT_MS);
			const broken = (why: string) => resolve({ state: "broken", why });
			child.on("error", (error) => {
				clearTimeout(limit);
				broken(`${name} did not start: ${error.message}`);
			});
			child.on("close", () => {
				running = undefined;
				clearTimeout(limit);
				if (late)
					return broken(
						`${basename(test)} hung for ${LIMIT_MS / 60_000} minutes.`,
					);
				if (kindOf(test) === "go") return resolve(outcomeOfGo(output));
				if (!existsSync(report))
					return broken(`It wrote no report: ${output.slice(-600)}`);
				resolve(outcomeOfReport(JSON.parse(readFileSync(report, "utf8"))));
			});
		});
}
