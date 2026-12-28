import { readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import times from "./pg-shards.json";
import { partsOf, secondsOf, type Timed } from "./pg-shards";

const root = join(import.meta.dirname, "../..");
const files: Timed[] = readdirSync(join(root, "src"), {
	recursive: true,
	encoding: "utf8",
})
	.filter((file) => file.endsWith(".pg.test.ts"))
	.map((file) => ({
		file: `src/${file}`,
		alone: file.endsWith(".perf.pg.test.ts"),
	}));

/** What a part takes: the files that run alone, then the rest on four workers. */
const secondsOfPart = (part: readonly Timed[]) => {
	const sum = (alone: boolean) =>
		part
			.filter((f) => f.alone === alone)
			.reduce((all, f) => all + secondsOf(f.file), 0);
	return sum(true) + sum(false) / 4;
};

describe("the parts of the Postgres suite", () => {
	it("hold every file once", () => {
		const parts = partsOf(files, 4, 4);
		expect(parts).toHaveLength(4);
		expect(
			parts
				.flat()
				.map((f) => f.file)
				.sort(),
		).toEqual(files.map((f) => f.file).sort());
	});

	it("are the same whatever order the files come in", () => {
		expect(partsOf([...files].reverse(), 4, 4)).toEqual(partsOf(files, 4, 4));
	});

	it("take a like amount of time", () => {
		const seconds = partsOf(files, 4, 4).map(secondsOfPart);
		expect(Math.max(...seconds) / Math.min(...seconds)).toBeLessThan(1.15);
	});

	it("give a file that runs alone its whole length", () => {
		const [long = ""] = Object.entries(times)
			.sort(([, a], [, b]) => b - a)
			.map(([file]) => file);
		const short = Array.from({ length: 1000 }, (_, i) => ({
			file: `short-${i}`,
			alone: false,
		}));
		const beside = (alone: boolean) =>
			partsOf([{ file: long, alone }, ...short], 2, 4).find((part) =>
				part.some((f) => f.file === long),
			)?.length ?? 0;
		expect(beside(true)).toBeLessThan(beside(false));
	});
});

it("times only files that are there", () => {
	const known = new Set(files.map((f) => f.file));
	expect(Object.keys(times).filter((file) => !known.has(file))).toEqual([]);
});
