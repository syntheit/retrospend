/**
 * M7 PR0: who uses the movement rules today, found by scanning the source,
 * so the domain extraction (PR 1b) has to account for every one of them. A
 * change in this list fails here on purpose: update it in the PR that moves
 * the rule, and say where each importer went.
 *
 * The plan (slice-device-envelopes.md, Revision 2, item 7) names month-read,
 * draft-store, draft-preview and use-my-plan as importers of takeBackCap.
 * The scan says otherwise: they import other things from planning.ts
 * (coverOverview, fillFromTargets, coverSources, SavedPlanLine, saveHome), and
 * takeBackCap has one importer, movement-state.ts (and its own test).
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(__dirname, "../../../..");
const ENVELOPE = join(ROOT, "src/server/services/envelope");
const SELF = relative(ROOT, __filename);
const SKIP = new Set([
	"node_modules",
	".next",
	"generated",
	".git",
	".claude",
	"dist",
]);

function sources(dir: string, out: string[] = []): string[] {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (SKIP.has(entry.name)) continue;
		const path = join(dir, entry.name);
		if (entry.isDirectory()) sources(path, out);
		else if (/\.(ts|tsx)$/.test(entry.name)) out.push(path);
	}
	return out;
}

const FILES = ["src", "packages", "apps"]
	.flatMap((d) => sources(join(ROOT, d)))
	.filter((f) => relative(ROOT, f) !== SELF);

const TEXT = new Map(FILES.map((f) => [f, readFileSync(f, "utf8")]));

/** The code of a file: comments and the text inside quotes are cut, so a name in prose or a test title is not a use. */
const CODE = new Map(
	[...TEXT].map(([f, text]) => [
		f,
		text
			.replace(/\/\*[\s\S]*?\*\//g, "")
			.replace(/(^|[^:])\/\/.*$/gm, "$1")
			.replace(
				/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/g,
				'""',
			),
	]),
);

/** The module a specifier names, as a path without extension. */
function resolveSpec(from: string, spec: string): string | null {
	if (spec.startsWith("~/")) return join(ROOT, "src", spec.slice(2));
	if (spec.startsWith(".")) return resolve(dirname(from), spec);
	return null;
}

const IMPORT = /import\s+(?:type\s+)?([^;]*?)\s+from\s+["']([^"']+)["']/gs;

/** Every named import of a module in the envelope folder: file -> names. */
function importersOf(module: string): Record<string, string[]> {
	const target = join(ENVELOPE, module);
	const found: Record<string, string[]> = {};
	for (const [file, text] of TEXT) {
		for (const m of text.matchAll(IMPORT)) {
			if (resolveSpec(file, m[2] as string) !== target) continue;
			const names = (m[1] as string)
				.replace(/[{}]/g, "")
				.split(",")
				.map(
					(n) =>
						n
							.trim()
							.replace(/^type\s+/, "")
							.split(/\s+as\s+/)[0] as string,
				)
				.filter(Boolean);
			found[relative(ROOT, file)] = [
				...(found[relative(ROOT, file)] ?? []),
				...names,
			].sort();
		}
	}
	return Object.fromEntries(Object.entries(found).sort());
}

/** Files whose code uses a name at all, imported or not (a word match). */
function mentions(name: string): string[] {
	const word = new RegExp(`\\b${name}\\b`);
	return [...CODE]
		.filter(([, text]) => word.test(text))
		.map(([file]) => relative(ROOT, file))
		.sort();
}

function definitions(name: string): string[] {
	const def = new RegExp(
		`^\\s*(?:export\\s+)?(?:async\\s+)?(?:function|class|const)\\s+${name}\\b`,
		"m",
	);
	return [...CODE]
		.filter(([, text]) => def.test(text))
		.map(([file]) => relative(ROOT, file))
		.sort();
}

function exported(name: string, file: string): boolean {
	const text = CODE.get(join(ROOT, file)) ?? "";
	return new RegExp(
		`^export\\s+(?:async\\s+)?(?:function|class|const)\\s+${name}\\b`,
		"m",
	).test(text);
}

const E = "src/server/services/envelope";

describe("who uses the movement rules", () => {
	it("scans the repo it is meant to (not an empty list)", () => {
		expect(FILES.length).toBeGreaterThan(1_000);
		expect(TEXT.get(join(ENVELOPE, "movement.service.ts"))).toContain(
			"assignRows",
		);
	});

	it("movement-state.ts (checkMonth, checkEnvelope, Tracker, snapshots, lock) is imported by", () => {
		expect(importersOf("movement-state")).toEqual({
			[`${E}/change-undo.service.ts`]: [
				"NewMovement",
				"Snapshot",
				"lockedSnapshot",
			],
			[`${E}/combine.service.ts`]: [
				"NewMovement",
				"Snapshot",
				"checkEnvelope",
				"snapshot",
			],
			[`${E}/crud-shared.ts`]: [
				"NewMovement",
				"Snapshot",
				"lockedSnapshot",
				"snapshot",
			],
			[`${E}/crud.service.ts`]: ["Snapshot", "checkEnvelope", "snapshot"],
			[`${E}/draft.service.ts`]: [
				"NewMovement",
				"Snapshot",
				"Tracker",
				"checkEnvelope",
				"lockedSnapshot",
			],
			[`${E}/fix.service.ts`]: ["NewMovement", "Snapshot", "lockedSnapshot"],
			[`${E}/limit-target.ts`]: ["NewMovement"],
			[`${E}/limits.service.ts`]: ["checkEnvelope", "lockedSnapshot"],
			[`${E}/movement.service.ts`]: [
				"NewMovement",
				"Snapshot",
				"Tracker",
				"checkEnvelope",
				"checkMonth",
				"lockedSnapshot",
				"snapshot",
			],
			[`${E}/month-close.service.ts`]: ["lockBook"],
			[`${E}/period.service.ts`]: ["lockBook"],
			[`${E}/rule-crud.service.ts`]: ["lockedSnapshot"],
			[`${E}/rule.service.ts`]: ["lockBook"],
			[`${E}/setup-undo-contention.pg.test.ts`]: ["lockBook"],
			[`${E}/setup-undo.service.ts`]: ["lockBook"],
			[`${E}/splits.service.ts`]: ["lockedSnapshot"],
			[`${E}/starting-money.service.ts`]: ["lockedSnapshot"],
			[`${E}/style.service.ts`]: ["lockBook"],
			[`${E}/summary.service.ts`]: ["snapshot"],
			[`${E}/target.service.ts`]: [
				"checkEnvelope",
				"lockedSnapshot",
				"snapshot",
			],
			[`${E}/welcome.service.ts`]: ["lockBook"],
		});
	});

	it("movement.service.ts (insert, replay, result, assignPlan, undo, assign, move) is imported by", () => {
		expect(Object.keys(importersOf("movement.service"))).toEqual([
			"src/server/services/api-v1/budget/undo.ts",
			`${E}/crud-shared.ts`,
			`${E}/draft.service.ts`,
			`${E}/fix.service.ts`,
			`${E}/limits.service.ts`,
			`${E}/movement.mutation.ts`,
			`${E}/rule-crud.service.ts`,
			`${E}/use-my-plan.ts`,
			"src/server/services/income/plan-seam.ts",
		]);
	});

	it("planning.ts is imported by", () => {
		expect(importersOf("planning")).toEqual({
			[`${E}/draft-preview.ts`]: ["coverSources"],
			[`${E}/draft-store.ts`]: ["SavedPlanLine"],
			[`${E}/month-read.ts`]: ["coverOverview", "fillFromTargets"],
			[`${E}/movement-state.ts`]: ["takeBackCap"],
			[`${E}/scenarios-plan.test.ts`]: ["fillFromTargets"],
			[`${E}/scenarios.test.ts`]: [
				"coverSources",
				"fillFromTargets",
				"moveCap",
			],
			[`${E}/take-back.test.ts`]: ["takeBackCap"],
			[`${E}/use-my-plan.ts`]: ["SavedPlanLine", "fillFromTargets", "saveHome"],
		});
	});

	it("takeBackCap: defined once in planning.ts, used by movement-state.ts and its test", () => {
		expect(definitions("takeBackCap")).toEqual([`${E}/planning.ts`]);
		expect(mentions("takeBackCap")).toEqual([
			`${E}/movement-state.ts`,
			`${E}/planning.ts`,
			`${E}/take-back.test.ts`,
		]);
	});

	it("checkMonth, checkEnvelope and Tracker: defined and exported by movement-state.ts", () => {
		for (const name of ["checkMonth", "checkEnvelope", "Tracker"]) {
			expect(definitions(name), name).toEqual([`${E}/movement-state.ts`]);
			expect(exported(name, `${E}/movement-state.ts`), name).toBe(true);
		}
		expect(mentions("checkMonth")).toEqual([
			`${E}/movement-state.ts`,
			`${E}/movement.service.ts`,
		]);
		expect(mentions("Tracker")).toEqual([
			`${E}/draft.service.ts`,
			`${E}/movement-state.ts`,
			`${E}/movement.service.ts`,
		]);
		expect(mentions("checkEnvelope")).toEqual([
			`${E}/combine.service.ts`,
			`${E}/crud.service.ts`,
			`${E}/draft.service.ts`,
			`${E}/limits.service.ts`,
			`${E}/movement-state.ts`,
			`${E}/movement.service.ts`,
			`${E}/target.service.ts`,
		]);
	});

	it("assignRows, moveRow, matchesAssign and sameRow are private to movement.service.ts", () => {
		for (const name of ["assignRows", "moveRow", "matchesAssign"]) {
			expect(definitions(name), name).toEqual([`${E}/movement.service.ts`]);
			expect(mentions(name), name).toEqual([`${E}/movement.service.ts`]);
			expect(exported(name, `${E}/movement.service.ts`), name).toBe(false);
		}
		// sameRow is also a local of the import matcher and of a phone hook: unrelated.
		expect(definitions("sameRow")).toEqual([
			"apps/mobile/src/features/wealth/useWealthDevice.ts",
			`${E}/movement.service.ts`,
			"src/server/services/import/match.ts",
		]);
		expect(exported("sameRow", `${E}/movement.service.ts`)).toBe(false);
		expect(mentions("sameRow")).toEqual([
			"apps/mobile/src/features/wealth/useWealthDevice.ts",
			`${E}/movement.service.ts`,
			"src/server/services/import/match.ts",
		]);
	});
});
