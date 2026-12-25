/**
 * M7 PR0, updated by PR 1b: who uses the movement rules, found by scanning
 * the source. The rules (checkMonth, checkEnvelope, Tracker, takeBackCap,
 * assignRows, moveRow, sameRow, matchesAssign) have one owner,
 * packages/domain/src/envelope/movement.ts; the server's movement-state.ts
 * keeps the lock and the snapshot loading, and every service calls the
 * domain. A change in this list fails here on purpose: update it in the PR
 * that moves a rule, and say where each user went.
 *
 * takeBackCap used to sit in planning.ts and had one importer, movement-state.ts
 * (and its own test); it moved to the domain with the rest.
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
const D = "packages/domain/src/envelope/movement.ts";
/** The device engine's movement writes: the same domain rules, over the device store. */
const DEVICE_WRITE = "packages/engine/src/movement-write-local.ts";
/** The same rules run again over queued rows (the overlay's SET, the discard check). */
const DEVICE_REPLAY = "packages/engine/src/device/movement-replay.ts";
const DT = "packages/domain/src/envelope/movement.test.ts";

describe("who uses the movement rules", () => {
	it("scans the repo it is meant to (not an empty list)", () => {
		expect(FILES.length).toBeGreaterThan(1_000);
		expect(TEXT.get(join(ENVELOPE, "movement.service.ts"))).toContain(
			"assignRows",
		);
	});

	it("movement-state.ts (snapshots, lock, and the NewMovement and Snapshot types) is imported by", () => {
		expect(importersOf("movement-state")).toEqual({
			[`${E}/carry-cap.ts`]: ["Snapshot"],
			[`${E}/change-undo.service.ts`]: ["NewMovement", "Snapshot"],
			[`${E}/combine.service.ts`]: ["NewMovement", "Snapshot", "snapshot"],
			[`${E}/crud-shared.ts`]: [
				"NewMovement",
				"Snapshot",
				"lockedSnapshot",
				"snapshot",
			],
			[`${E}/crud.service.ts`]: ["Snapshot", "snapshot"],
			[`${E}/draft.service.ts`]: ["NewMovement", "Snapshot", "lockedSnapshot"],
			[`${E}/fix.service.ts`]: ["NewMovement", "Snapshot", "lockedSnapshot"],
			[`${E}/kept-movement.ts`]: ["Snapshot", "lockedSnapshot"],
			[`${E}/limit-target.ts`]: ["NewMovement"],
			[`${E}/movement.service.ts`]: [
				"NewMovement",
				"Snapshot",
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
			[`${E}/target.service.ts`]: ["snapshot"],
			[`${E}/welcome.service.ts`]: ["lockBook"],
		});
	});

	it("movement.service.ts (insert, replay, result, assignPlan, undo, assign, move, checkHandedBack) is imported by", () => {
		expect(Object.keys(importersOf("movement.service"))).toEqual([
			"src/server/services/api-v1/budget/undo.ts",
			`${E}/crud-shared.ts`,
			`${E}/draft.service.ts`,
			`${E}/fix.service.ts`,
			// The checks of a movement a phone keeps after a restore.
			`${E}/kept-movement.ts`,
			`${E}/limits.service.ts`,
			`${E}/movement.mutation.ts`,
			`${E}/rule-crud.service.ts`,
			`${E}/use-my-plan.ts`,
			"src/server/services/income/plan-seam.ts",
		]);
	});

	it("a MOVE row with a batch is written by an envelope edit alone, so checkMove may leave it uncapped", () => {
		const writers = [...TEXT]
			.map(([file, text]) => [relative(ROOT, file), text] as const)
			.filter(
				([file, text]) =>
					file.startsWith(E) &&
					!/test|__tests__/.test(file) &&
					/kind: "MOVE"/.test(text),
			)
			.map(([file]) => file);
		expect(writers).toEqual([`${E}/crud.service.ts`]);
		// `move` writes the kind it is asked for, with no batch.
		expect(TEXT.get(join(ENVELOPE, "movement.service.ts"))).toMatch(
			/kind: input\.kind,\s*batchId: null,/,
		);
		expect(TEXT.get(join(ROOT, D))).toMatch(
			/kind: input\.kind,\s*batchId: null,/,
		);
		expect(mentions("neutralRows")).toEqual([
			`${E}/combine.service.ts`,
			`${E}/crud-shared.ts`,
			`${E}/crud.service.ts`,
		]);
	});

	it("planning.ts is imported by", () => {
		expect(importersOf("planning")).toEqual({
			[`${E}/draft-preview.ts`]: ["coverSources"],
			[`${E}/draft-store.ts`]: ["SavedPlanLine"],
			[`${E}/month-read.ts`]: ["coverOverview", "fillFromTargets"],
			[`${E}/scenarios-plan.test.ts`]: ["fillFromTargets"],
			[`${E}/scenarios.test.ts`]: ["coverSources", "fillFromTargets"],
			[`${E}/use-my-plan.ts`]: ["SavedPlanLine", "fillFromTargets", "saveHome"],
		});
	});

	it("takeBackCap: defined once, in the domain, used by it and its tests", () => {
		expect(definitions("takeBackCap")).toEqual([D]);
		expect(mentions("takeBackCap")).toEqual([
			DT,
			D,
			"packages/domain/src/envelope/take-back.test.ts",
			`${E}/scenarios.test.ts`,
		]);
	});

	it("checkMonth, checkEnvelope and Tracker: defined and exported by the domain only", () => {
		for (const name of ["checkMonth", "checkEnvelope", "Tracker"]) {
			expect(definitions(name), name).toEqual([D]);
			expect(exported(name, D), name).toBe(true);
			expect(exported(name, `${E}/movement-state.ts`), name).toBe(false);
		}
		// The device engine calls the same rules (movement-write-local.ts, movement-discard.ts).
		expect(mentions("checkMonth")).toEqual([
			DT,
			D,
			DEVICE_WRITE,
			`${E}/kept-movement.ts`,
			`${E}/movement.service.ts`,
		]);
		expect(mentions("Tracker")).toEqual([
			DT,
			D,
			`${E}/draft.service.ts`,
			`${E}/kept-movement.ts`,
			`${E}/movement.service.ts`,
		]);
		expect(mentions("checkEnvelope")).toEqual([
			DT,
			D,
			// The device's set-target and rename call the same rule (envelope-edit-local.ts).
			"packages/engine/src/envelope-edit-local.ts",
			`${E}/combine.service.ts`,
			`${E}/crud.service.ts`,
			`${E}/draft.service.ts`,
			`${E}/kept-movement.ts`,
			`${E}/limits.service.ts`,
			`${E}/movement.service.ts`,
			`${E}/target.service.ts`,
		]);
	});

	it("assignRows, moveRow and matchesAssign: defined and exported by the domain, called by movement.service.ts, and moveRow by kept-movement.ts", () => {
		for (const name of ["assignRows", "moveRow", "matchesAssign"]) {
			expect(definitions(name), name).toEqual([D]);
			expect(mentions(name), name).toEqual([
				DT,
				D,
				...(name === "matchesAssign" ? [] : [DEVICE_REPLAY]),
				DEVICE_WRITE,
				...(name === "moveRow" ? [`${E}/kept-movement.ts`] : []),
				`${E}/movement.service.ts`,
			]);
			expect(exported(name, D), name).toBe(true);
			expect(exported(name, `${E}/movement.service.ts`), name).toBe(false);
		}
		// sameRow is also a local of the import matcher and of a phone hook: unrelated.
		expect(definitions("sameRow")).toEqual([
			"apps/mobile/src/features/wealth/useWealthDevice.ts",
			D,
			"src/server/services/import/match.ts",
		]);
		expect(exported("sameRow", D)).toBe(true);
		expect(exported("sameRow", `${E}/movement.service.ts`)).toBe(false);
		expect(mentions("sameRow")).toEqual([
			"apps/mobile/src/features/wealth/useWealthDevice.ts",
			DT,
			D,
			DEVICE_WRITE,
			`${E}/movement.service.ts`,
			"src/server/services/import/match.ts",
		]);
	});

	it("the server calls the domain: every rule the services use comes from its import", () => {
		const imported = (file: string) => {
			const m = (TEXT.get(join(ROOT, file)) ?? "").match(
				/import\s*\{([^}]*)\}\s*from\s*"@retrospend\/domain\/envelope\/movement"/,
			);
			return (m?.[1] ?? "")
				.split(",")
				.map((n) => n.trim())
				.filter(Boolean)
				.sort();
		};
		expect(imported(`${E}/movement.service.ts`)).toEqual([
			"Tracker",
			"assignRows",
			"checkEnvelope",
			"checkMonth",
			"matchesAssign",
			"moveRow",
			"sameRow",
		]);
		expect(imported(`${E}/draft.service.ts`)).toEqual([
			"Tracker",
			"checkEnvelope",
		]);
		for (const f of ["combine", "crud", "limits", "target"])
			expect(imported(`${E}/${f}.service.ts`), f).toEqual(["checkEnvelope"]);
	});

	it("OVER_CAP and MONTH_CLOSED are thrown by the domain's movement rules, and by these other rules only", () => {
		const throwers = (code: string) =>
			[...TEXT]
				.filter(
					([f, text]) =>
						!/\.test\.tsx?$/.test(f) &&
						(new RegExp(`new EnvelopeError\\(\\s*"${code}"`).test(text) ||
							// The movement cap throws its own OVER_CAP class (availableMinor in the book currency).
							(code === "OVER_CAP" && /new EnvelopeCapError\(/.test(text))),
				)
				.map(([f]) => relative(ROOT, f))
				.sort();
		// Each non-domain entry is a different rule: it does not decide a movement.
		expect(throwers("OVER_CAP")).toEqual([
			D,
			`${E}/carry-cap.ts`, // carry overspend: at most what the closed month went over
			`${E}/draft.service.ts`, // what-if apply: out of To assign, at most what it holds
			`${E}/splits.service.ts`, // forgive: at most what they owe
		]);
		expect(throwers("MONTH_CLOSED")).toEqual([
			D,
			`${E}/draft.service.ts`, // a saved plan whose month has passed
			`${E}/month-read.ts`, // fill from targets on a closed month
		]);
	});
});
