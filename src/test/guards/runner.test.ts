import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GUARDS } from "./list";
import { commandOf, outcomeOfGo, outcomeOfReport } from "./run-test";
import {
	exitCodeOf,
	type Guard,
	kindOf,
	kindOfGuard,
	lineOf,
	misfit,
	type Outcome,
	requireOwnNames,
	runGuards,
	shardOf,
	without,
} from "./runner";

// The runner is what says whether every other test would notice, so each of its
// own answers is held here: a guard nobody missed, one that was missed for the
// wrong reason, and an entry that no longer says anything.

let root: string;
const LOCK = "if (locked) throw new Error();\n";
const CODE = `open();\n${LOCK}read();\n`;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "guards-test-"));
	mkdirSync(join(root, "src"));
	writeFileSync(join(root, "src/door.ts"), CODE);
	writeFileSync(join(root, "src/door.test.ts"), "");
	writeFileSync(join(root, "src/other.test.ts"), "");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const guard = (over: Partial<Guard> = {}): Guard => ({
	id: "door.locked",
	what: "a locked door stays shut",
	file: "src/door.ts",
	find: LOCK,
	replace: "",
	tests: ["src/door.test.ts"],
	...over,
});
const code = () => readFileSync(join(root, "src/door.ts"), "utf8");
const GREEN: Outcome = { state: "green" };
const RED: Outcome = { state: "red", failed: ["stays shut"] };
/** A test that looks at the code as a real one would. */
const missesTheLock = async () => (code().includes(LOCK) ? GREEN : RED);

describe("a run", () => {
	it("takes the guard out, sees the test go red, and puts the code back", async () => {
		const seen: string[] = [];
		const verdicts = await runGuards(root, [guard()], async () => {
			seen.push(code());
			return missesTheLock();
		});
		expect(verdicts).toEqual([{ id: "door.locked", verdict: "caught" }]);
		expect(seen).toEqual([CODE, "open();\nread();\n"]);
		expect(code()).toBe(CODE);
		expect(exitCodeOf(verdicts)).toBe(0);
	});

	it("reports a guard that nobody missed, by name, file and promise, and fails", async () => {
		const verdicts = await runGuards(root, [guard()], async () => GREEN);
		expect(verdicts).toEqual([
			{ id: "door.locked", verdict: "missed", green: ["src/door.test.ts"] },
		]);
		const line = lineOf(verdicts[0] as never, [guard()]);
		for (const part of ["MISSED", "door.locked", "src/door.ts", "stays shut"])
			expect(line).toContain(part);
		expect(exitCodeOf(verdicts)).toBe(1);
	});

	it("wants every test that is named to go red, not one of them", async () => {
		const both = guard({ tests: ["src/door.test.ts", "src/other.test.ts"] });
		const [verdict] = await runGuards(root, [both], async (test) =>
			test === "src/other.test.ts" ? GREEN : missesTheLock(),
		);
		expect(verdict).toMatchObject({
			verdict: "missed",
			green: ["src/other.test.ts"],
		});
	});

	it("does not take a test for a witness that is red anyway, or that does not load without the guard", async () => {
		const [always] = await runGuards(root, [guard()], async () => RED);
		expect(always).toMatchObject({
			verdict: "error",
			why: expect.stringContaining("red with the guard in its place"),
		});
		const [unloaded] = await runGuards(root, [guard()], async () =>
			code().includes(LOCK) ? GREEN : { state: "broken", why: "Syntax error" },
		);
		expect(unloaded).toMatchObject({
			verdict: "error",
			why: expect.stringMatching(/none missed it.*Syntax error/),
		});
		expect(code()).toBe(CODE);
	});

	it("an entry that no longer fits is an error and the others still run", async () => {
		const gone = guard({ id: "door.gone", find: "if (bolted) return;" });
		const verdicts = await runGuards(root, [gone, guard()], missesTheLock);
		expect(verdicts).toMatchObject([
			{
				verdict: "error",
				why: expect.stringMatching(
					/src\/door\.ts does not hold the text "if \(bolted\) return;" any more.*take the entry out/,
				),
			},
			{ verdict: "caught" },
		]);
		expect(exitCodeOf(verdicts)).toBe(1);
	});

	it("puts the code back also when the test runner itself dies", async () => {
		let runs = 0;
		const dies = async (): Promise<Outcome> => {
			if (++runs > 1) throw new Error("no more processes");
			return GREEN;
		};
		await expect(runGuards(root, [guard()], dies)).rejects.toThrow("no more");
		expect(code()).toBe(CODE);
	});

	it("takes out what covers for a guard together with it", async () => {
		const also = [{ file: "src/door.ts", find: "read();\n", replace: "" }];
		const seen: string[] = [];
		await runGuards(root, [guard({ also })], async () => {
			seen.push(code());
			return missesTheLock();
		});
		expect(seen[1]).toBe("open();\n");
		expect(code()).toBe(CODE);
	});

	it("runs a test as it is once, however many guards name it", async () => {
		let asItIs = 0;
		const twice = [guard(), guard({ id: "door.other", find: "open();\n" })];
		await runGuards(root, twice, async () => {
			if (code() === CODE) asItIs++;
			return code() === CODE ? GREEN : RED;
		});
		expect(asItIs).toBe(1);
	});

	it("that checked nothing is no success", () => {
		expect(exitCodeOf([])).toBe(1);
	});
});

describe("an entry", () => {
	it("names one place", () => {
		expect(() =>
			without("a;\na;\n", { file: "f.ts", find: "a;", replace: "" }),
		).toThrow('f.ts holds the text "a;" 2 times');
		expect(() =>
			without("a;\n", { file: "f.ts", find: "a;", replace: "a;" }),
		).toThrow("changes nothing");
	});

	it("is refused for a file, or a test, that is not there", () => {
		expect(misfit(root, guard())).toBeNull();
		expect(misfit(root, guard({ file: "src/window.ts" }))).toContain(
			"src/window.ts is not there",
		);
		expect(misfit(root, guard({ tests: ["src/old.test.ts :: x"] }))).toContain(
			"The test file src/old.test.ts is not there",
		);
		expect(misfit(root, guard({ tests: [] }))).toBe("No test is named.");
	});

	it("does not let a phone's test stand for code it only sees in the bundle", () => {
		const phone = "apps/mobile/a.test.ts";
		mkdirSync(join(root, "apps/mobile"), { recursive: true });
		writeFileSync(join(root, phone), "");
		expect(misfit(root, guard({ tests: [phone] }))).toContain("built bundle");
	});

	it("has a name of its own", () => {
		expect(() => requireOwnNames([guard(), guard()])).toThrow("door.locked");
	});
});

describe("the shards", () => {
	it("hold every guard of the list once, and are about as long as each other", () => {
		const of = 5;
		const shards = Array.from({ length: of }, (_, i) =>
			shardOf(GUARDS, i + 1, of),
		);
		expect(
			shards
				.flat()
				.map((g) => g.id)
				.sort(),
		).toEqual(GUARDS.map((g) => g.id).sort());
		for (const shard of shards) expect(shard.length).toBeGreaterThan(0);
		expect(shardOf(GUARDS, 1, 1)).toHaveLength(GUARDS.length);
	});

	it("that do not exist are refused", () => {
		for (const [at, of] of [
			[0, 3],
			[4, 3],
			[Number.NaN, 3],
		] as const)
			expect(() => shardOf(GUARDS, at, of)).toThrow("There is no shard");
	});
});

describe("what a test run says", () => {
	const report = (...assertionResults: { status: string }[]) => ({
		testResults: [
			{
				assertionResults: assertionResults.map((a) => ({
					fullName: " door stays shut",
					...a,
				})),
			},
		],
	});

	it("is red for a failed test only, and green when one ran", () => {
		expect(
			outcomeOfReport(report({ status: "passed" }, { status: "failed" })),
		).toEqual({ state: "red", failed: ["door stays shut"] });
		expect(
			outcomeOfReport(report({ status: "passed" }, { status: "skipped" })),
		).toEqual(GREEN);
	});

	it("is nothing when no title fits or the file did not load", () => {
		expect(outcomeOfReport(report({ status: "skipped" })).state).toBe("broken");
		expect(outcomeOfReport({ testResults: [] }).state).toBe("broken");
		expect(
			outcomeOfReport({
				testResults: [{ message: "Unexpected token", assertionResults: [] }],
			}),
		).toEqual({
			state: "broken",
			why: "It did not load: Unexpected token",
		});
	});

	it("is read from go's own lines too", () => {
		const lines = (...events: object[]) =>
			events.map((e) => JSON.stringify(e)).join("\n");
		expect(
			outcomeOfGo(lines({ Action: "fail", Test: "TestA" }, { Action: "fail" })),
		).toEqual({ state: "red", failed: ["TestA"] });
		expect(
			outcomeOfGo(lines({ Action: "pass", Test: "TestA" }, { Action: "pass" })),
		).toEqual(GREEN);
		expect(
			outcomeOfGo(
				`# sidecar\nmain.go:3: declared and not used\n${lines({ Action: "fail" })}`,
			).state,
		).toBe("broken");
		// Every test skipped, for want of a database, or none of that name.
		expect(outcomeOfGo(lines({ Action: "pass" })).state).toBe("broken");
	});
});

it("asks each kind of test its own way, for the one title that is named", () => {
	const title = "stays shut (always)";
	const ask = (file: string) => commandOf(`${file} :: ${title}`, "/r.json");
	expect(kindOf("apps/mobile/src/a.test.ts :: x")).toBe("phone");
	const go = "sidecar/a_test.go :: TestA";
	expect(kindOfGuard(guard({ tests: [go] }))).toBe("go");
	expect(kindOfGuard(guard({ tests: [go, "src/a.pg.test.ts"] }))).toBe("pg");
	const phone = ask("apps/mobile/src/a.test.ts");
	expect(phone.cwd).toBe("apps/mobile");
	expect(phone.command).toContain("src/a.test.ts");
	expect(phone.command).toContain("stays shut \\(always\\)");
	expect(ask("src/a.pg.test.ts").command).toContain("vitest.pg.config.ts");
	expect(ask("src/a.test.ts").command).not.toContain("vitest.pg.config.ts");
	expect(commandOf("sidecar/tasks/a_test.go :: TestA", "/r")).toEqual({
		cwd: "sidecar/tasks",
		command: ["go", "test", "-json", "-count=1", "-run", "^TestA$", "."],
	});
});
