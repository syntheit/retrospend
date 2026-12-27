// Whether a test would notice that a guard is gone. Each entry of the list
// (./list) names a guard by its exact text; this takes them out one at a time,
// runs the tests that must go red, and puts the text back. Pure: the copy it
// works in and the way a test runs are given to it (./copy.ts, ./run-test.ts).
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface Edit {
	/** From the root of the repository. */
	file: string;
	/** The exact text to take out. It has to be there once. */
	find: string;
	/** What stands there instead: nothing, or the same without the guard. */
	replace: string;
}
export interface Guard extends Edit {
	/** `<area>.<name>`, unique in the whole list. */
	id: string;
	/** What it holds, in a few words: the promise that goes with it. */
	what: string;
	/** Each must go red: a test file, or `<file> :: <words of one test's title>`. */
	tests: readonly string[];
	/** Guards that cover for this one, taken out with it. */
	also?: readonly Edit[];
}

export type Kind = "unit" | "phone" | "go" | "pg";
/** How long one run takes next to a unit test, so that shards end together. */
const WEIGHT: Record<Kind, number> = { unit: 1, go: 1, phone: 2, pg: 4 };

export const fileOf = (test: string): string => test.split(" :: ")[0] as string;
export const titleOf = (test: string): string | undefined =>
	test.split(" :: ")[1];

export function kindOf(test: string): Kind {
	const file = fileOf(test);
	if (file.endsWith("_test.go")) return "go";
	if (file.endsWith(".pg.test.ts")) return "pg";
	return file.startsWith("apps/mobile/") ? "phone" : "unit";
}
/** The tests of a guard may differ in kind; the slowest says where it runs. */
export const kindOfGuard = ({ tests }: Guard): Kind =>
	tests
		.map(kindOf)
		.reduce(
			(slowest, kind) => (WEIGHT[kind] > WEIGHT[slowest] ? kind : slowest),
			kindOf(tests[0] ?? ""),
		);

/** What a run of one test file, or of one title in it, came to. */
export type Outcome =
	| { state: "green" }
	| { state: "red"; failed: string[] }
	/** No test said anything: it did not load, or no title fits. */
	| { state: "broken"; why: string };
export type RunTest = (test: string) => Promise<Outcome>;

export type Verdict =
	/** Every test named went red. */
	| { id: string; verdict: "caught" }
	/** Nobody missed the guard: these stayed green without it. */
	| { id: string; verdict: "missed"; green: string[] }
	/** The entry says nothing about the guard any more. */
	| { id: string; verdict: "error"; why: string };

const quote = (text: string) => {
	const [line = ""] = text.trim().split("\n");
	return JSON.stringify(line.length > 90 ? `${line.slice(0, 90)}...` : line);
};

/** `source` without the guard. Throws when the text is not there exactly once. */
export function without(source: string, { file, find, replace }: Edit): string {
	const parts = source.split(find);
	if (find === "" || parts.length === 1)
		throw new Error(
			`${file} does not hold the text ${quote(find)} any more. If the guard moved or was rewritten, put its new text into the list; if it is gone on purpose, take the entry out.`,
		);
	if (parts.length > 2)
		throw new Error(
			`${file} holds the text ${quote(find)} ${parts.length - 1} times. Take in more of the lines around it, so that it names one place.`,
		);
	if (find === replace)
		throw new Error(`${file}: the entry changes nothing at ${quote(find)}.`);
	return parts.join(replace);
}

const editsOf = (guard: Guard): Edit[] => [guard, ...(guard.also ?? [])];

/** The phone's tests load the server's code from the built bundle, where a change of these is not seen. */
const IN_THE_BUNDLE = /^(src\/|packages\/device-(db|server)\/)/;

/** What is wrong with an entry, before any test runs; null when it fits the code. */
export function misfit(root: string, guard: Guard): string | null {
	try {
		const files = new Map<string, string>();
		for (const edit of editsOf(guard)) {
			const path = join(root, edit.file);
			if (!existsSync(path))
				throw new Error(
					`${edit.file} is not there. If the guard moved, name its new file; if it is gone on purpose, take the entry out.`,
				);
			const source = files.get(path) ?? readFileSync(path, "utf8");
			files.set(path, without(source, edit));
			if (guard.tests.some((t) => kindOf(t) === "phone"))
				if (IN_THE_BUNDLE.test(edit.file))
					throw new Error(
						`${edit.file} reaches the phone's tests in the built bundle only. Name a test that reads the source.`,
					);
		}
		if (guard.tests.length === 0) throw new Error("No test is named.");
		for (const test of guard.tests)
			if (!existsSync(join(root, fileOf(test))))
				throw new Error(
					`The test file ${fileOf(test)} is not there. Name the one that holds the guard now.`,
				);
		return null;
	} catch (error) {
		return (error as Error).message;
	}
}

/** Two entries under one name would hide each other in a report. */
export function requireOwnNames(guards: readonly Guard[]): void {
	const seen = new Set<string>();
	for (const { id } of guards) {
		if (seen.has(id)) throw new Error(`Two entries are named ${id}.`);
		seen.add(id);
	}
}

/**
 * Shard `at` of `of`, counted from 1. Entries of one test file stay together
 * where they can, since each shard first runs every file it uses as it is.
 */
export function shardOf(
	guards: readonly Guard[],
	at: number,
	of: number,
): Guard[] {
	if (!Number.isInteger(at) || !Number.isInteger(of) || at < 1 || at > of)
		throw new Error(`There is no shard ${at} of ${of}.`);
	const weight = (g: Guard) =>
		g.tests.reduce((sum, test) => sum + WEIGHT[kindOf(test)], 0);
	const key = (g: Guard) => `${g.tests[0]}\n${g.id}`;
	const sorted = [...guards].sort((a, b) => (key(a) < key(b) ? -1 : 1));
	const total = sorted.reduce((sum, g) => sum + weight(g), 0);
	let before = 0;
	return sorted.filter((guard) => {
		const middle = before + weight(guard) / 2;
		before += weight(guard);
		return Math.floor((middle / total) * of) === at - 1;
	});
}

/**
 * Takes each guard out in `root`, a copy nobody else uses, and puts it back. An
 * entry that does not fit is an error and never a skip, and the others still run.
 */
export async function runGuards(
	root: string,
	guards: readonly Guard[],
	runTest: RunTest,
	tell: (verdict: Verdict) => void = () => {},
): Promise<Verdict[]> {
	requireOwnNames(guards);
	/** How each test does with every guard in its place. */
	const asItIs = new Map<string, Promise<Outcome>>();
	const baseline = (test: string) => {
		const run = asItIs.get(test) ?? runTest(test);
		asItIs.set(test, run);
		return run;
	};

	async function judge(guard: Guard): Promise<Verdict> {
		const { id, tests } = guard;
		const error = (why: string): Verdict => ({ id, verdict: "error", why });
		const why = misfit(root, guard);
		if (why) return error(why);
		for (const test of tests) {
			const now = await baseline(test);
			if (now.state === "broken") return error(`${test}: ${now.why}`);
			if (now.state === "red")
				return error(
					`${test} is red with the guard in its place: ${now.failed[0]}`,
				);
		}
		const was = new Map<string, string>();
		try {
			for (const edit of editsOf(guard)) {
				const path = join(root, edit.file);
				const source = readFileSync(path, "utf8");
				if (!was.has(path)) was.set(path, source);
				writeFileSync(path, without(source, edit));
			}
			const green: string[] = [];
			for (const test of tests) {
				const outcome = await runTest(test);
				if (outcome.state === "broken")
					return error(
						`${test}: without the guard no test ran, so none missed it. Write a replacement that still loads. ${outcome.why}`,
					);
				if (outcome.state === "green") green.push(test);
			}
			return green.length > 0
				? { id, verdict: "missed", green }
				: { id, verdict: "caught" };
		} finally {
			for (const [path, source] of was) writeFileSync(path, source);
		}
	}

	const verdicts: Verdict[] = [];
	for (const guard of guards) {
		const verdict = await judge(guard);
		verdicts.push(verdict);
		tell(verdict);
	}
	return verdicts;
}

/** One line for a person. */
export function lineOf(verdict: Verdict, guards: readonly Guard[]): string {
	const guard = guards.find(({ id }) => id === verdict.id);
	switch (verdict.verdict) {
		case "caught":
			return `caught  ${verdict.id}`;
		case "missed":
			return `MISSED  ${verdict.id} (${guard?.file}): nobody noticed that it was gone. It holds: ${guard?.what}. Stayed green: ${verdict.green.join(", ")}`;
		case "error":
			return `ERROR   ${verdict.id}: ${verdict.why}`;
	}
}

/** Zero only when every guard was missed by its tests, and there was one. */
export const exitCodeOf = (verdicts: readonly Verdict[]): 0 | 1 =>
	verdicts.length > 0 && verdicts.every((v) => v.verdict === "caught") ? 0 : 1;
