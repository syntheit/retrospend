// Splits the Postgres suite so that its parts end together: `--shard=2/4` of
// `pnpm test:pg` gives each part a like amount of time, where Vitest's own way
// gives it a like number of files. The seconds in pg-shards.json were measured
// on GitHub; a file that is not there counts as a short one, so an old list
// costs balance and never a test.
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import {
	BaseSequencer,
	type TestSpecification,
	type Vitest,
} from "vitest/node";

/** Seconds of a file the list does not name, and what starting any file adds. */
const SHORT = 3;
const START = 2;

export interface Timed {
	file: string;
	/** Runs with no other file beside it (the quiet and the perf project). */
	alone: boolean;
}

const SECONDS = JSON.parse(
	readFileSync(join(import.meta.dirname, "pg-shards.json"), "utf8"),
) as Record<string, number>;
export const secondsOf = (file: string): number =>
	(SECONDS[file] ?? SHORT) + START;

const byName = (a: Timed, b: Timed) => (a.file < b.file ? -1 : 1);

/** The parts, longest file first, each to the part that would end soonest with it. */
export function partsOf<T extends Timed>(
	files: readonly T[],
	count: number,
	workers: number,
): T[][] {
	const parts = Array.from({ length: count }, () => ({
		files: [] as T[],
		alone: 0,
		beside: 0,
		longest: 0,
	}));
	const endWith = (part: (typeof parts)[number], { file, alone }: Timed) => {
		const seconds = secondsOf(file);
		return alone
			? part.alone + seconds + Math.max(part.longest, part.beside / workers)
			: part.alone +
					Math.max(part.longest, seconds, (part.beside + seconds) / workers);
	};
	const longestFirst = [...files].sort(
		(a, b) =>
			Number(b.alone) - Number(a.alone) ||
			secondsOf(b.file) - secondsOf(a.file) ||
			byName(a, b),
	);
	for (const timed of longestFirst) {
		const part = parts.reduce((best, next) => {
			const [a, b] = [endWith(best, timed), endWith(next, timed)];
			// A long file hides the short ones beside it: then the emptier part.
			return b < a || (b === a && next.beside < best.beside) ? next : best;
		});
		const seconds = secondsOf(timed.file);
		part.files.push(timed);
		if (timed.alone) part.alone += seconds;
		else {
			part.beside += seconds;
			part.longest = Math.max(part.longest, seconds);
		}
	}
	return parts.map((part) => part.files);
}

export class TimedSequencer extends BaseSequencer {
	private readonly root: string;
	constructor(vitest: Vitest) {
		super(vitest);
		this.root = vitest.config.root;
	}

	private timed = (spec: TestSpecification) => ({
		spec,
		file: relative(this.root, spec.moduleId).replaceAll("\\", "/"),
		alone: spec.project.config.maxWorkers === 1,
	});

	override async shard(specs: TestSpecification[]) {
		const { shard, maxWorkers } = this.ctx.config;
		if (!shard) return specs;
		const parts = partsOf(specs.map(this.timed), shard.count, maxWorkers);
		return (parts[shard.index - 1] ?? []).map(({ spec }) => spec);
	}

	/** Longest first within a project, so that no long file starts last. */
	override async sort(specs: TestSpecification[]) {
		const sorted = await super.sort(specs);
		const place = new Map(sorted.map((spec, at) => [spec, at]));
		const group = (spec: TestSpecification) =>
			spec.project.config.sequence.groupOrder;
		return sorted.sort(
			(a, b) =>
				group(a) - group(b) ||
				secondsOf(this.timed(b).file) - secondsOf(this.timed(a).file) ||
				(place.get(a) ?? 0) - (place.get(b) ?? 0),
		);
	}
}
