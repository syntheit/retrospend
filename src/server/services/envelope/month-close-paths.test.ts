/**
 * TRIPWIRE for docs/roadmap/slice-device-month-close.md ("Paths that reach
 * month_close and PLAN_FUND"). It finds, by searching the source tree, every
 * non-test file that writes a month_close row or writes or deletes a book's
 * PLAN_FUND rows, and compares the files with the list the plan names. It
 * proves no behavior: it fails when a file starts reaching these rows, so a
 * person decides on purpose whether the new path needs the device close's
 * rules (protected accounts, vault records) before it ships.
 *
 * A failure here means: add the file to EXPECTED with the reason, update the
 * plan's Paths list, and check the device close (PR2 on) honors the new path.
 * Renaming or moving a listed file trips it too, on purpose: the list is keyed
 * by file, so update the key with the move.
 *
 * What is searched, by file:
 * - "close-write": `.monthClose.create|createMany|update|updateMany|upsert|
 *   delete|deleteMany`, a raw INSERT, UPDATE or DELETE on month_close, or a
 *   dynamic `["monthClose"]` delegate.
 * - "book-delete": `budgetBook.delete|deleteMany`. month_close and
 *   budget_movement rows both cascade from the book (schema.prisma, checked
 *   below), so these are paths that delete closes and PLAN_FUND rows.
 * - "user-delete": `user.delete|deleteMany`. The book cascades from its
 *   creator (BudgetBook.createdBy, checked below), so deleting a user deletes
 *   their closes and PLAN_FUND rows too.
 * - "plan-fund-literal": any mention of PLAN_FUND (the kind a row is written
 *   or read with, or the contract's enum) or of the list that holds it
 *   (MONTH_FUNDING_KINDS).
 * - "plan-fund-call": `planFund` or `fundDelta`, the two functions that build
 *   PLAN_FUND rows, so a caller that never spells the kind is found too.
 *
 * Where the plan's list differs from the code (found while writing this):
 * the plan names setup-undo.service.ts:153-160 and legacy-migrate.batch.ts:171
 * as writers, but those lines only read month_close (the setup footprint and a
 * count of acknowledged closes). The deleting lines are the book deletes at
 * setup-undo.service.ts:409 and legacy-migrate.batch.ts:237, which cascade.
 * book.service.ts:387 does not write PLAN_FUND itself; it calls planFund.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const ROOTS = ["src", "packages", "apps", "scripts"];
const SKIP_DIRS = new Set([
	"node_modules",
	".next",
	"generated",
	"dist",
	"build",
	"Pods",
	".expo",
	"ios",
	"android",
	"test",
	"__tests__",
]);
const SOURCE = /\.(ts|tsx)$/;
const TEST_FILE = /\.test\.tsx?$|test-support\.ts$|\.d\.ts$/;

type Tag =
	| "close-write"
	| "book-delete"
	| "user-delete"
	| "plan-fund-literal"
	| "plan-fund-call";

const PATTERNS: ReadonlyArray<readonly [Tag, RegExp]> = [
	[
		"close-write",
		/\.monthClose\s*\.\s*(create|createMany|update|updateMany|upsert|delete|deleteMany)\b/,
	],
	[
		"close-write",
		/\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+("?public"?\.)?"?month_close"?/i,
	],
	["close-write", /\[\s*["'`]monthClose["'`]\s*\]/],
	["book-delete", /\.budgetBook\s*\.\s*(delete|deleteMany)\b/],
	["user-delete", /\.user\s*\.\s*(delete|deleteMany)\b/],
	["plan-fund-literal", /PLAN_FUND|MONTH_FUNDING_KINDS/],
	["plan-fund-call", /\b(planFund|fundDelta)\b/],
];

/** Tags per file for a set of files (path to text). Exported shape is what the tests compare. */
function scan(files: ReadonlyMap<string, string>) {
	const found = new Map<string, Tag[]>();
	for (const [path, text] of files) {
		const tags = new Set<Tag>();
		for (const [tag, re] of PATTERNS) if (re.test(text)) tags.add(tag);
		if (tags.size > 0) found.set(path, [...tags].sort());
	}
	return found;
}

function sourceFiles(root: string): Map<string, string> {
	const out = new Map<string, string>();
	const walk = (dir: string) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (entry.isSymbolicLink()) continue;
			const full = join(dir, entry.name);
			if (entry.isDirectory()) {
				if (!SKIP_DIRS.has(entry.name)) walk(full);
			} else if (SOURCE.test(entry.name) && !TEST_FILE.test(entry.name)) {
				out.set(relative(root, full), readFileSync(full, "utf8"));
			}
		}
	};
	for (const r of ROOTS) walk(join(root, r));
	return out;
}

const ENV = "src/server/services/envelope";

/** Each file with the tags it must have, and why that is safe or planned. Keyed by file. */
const EXPECTED: Readonly<Record<string, readonly Tag[]>> = {
	// ensureMonthsClosed's closeAndRevise: createMany of new closes, update of revised ones.
	[`${ENV}/month-revise.ts`]: ["close-write"],
	// fillClosedProjects: adds where projects counted to a close that does not say it.
	[`${ENV}/closed-projects.service.ts`]: ["close-write"],
	// acknowledgeMonth: the one person's write on a close.
	[`${ENV}/summary.service.ts`]: ["close-write"],
	// Deleting the book cascades to its closes and PLAN_FUND rows.
	[`${ENV}/setup-undo.service.ts`]: ["book-delete"],
	[`${ENV}/legacy-migrate.batch.ts`]: ["book-delete", "plan-fund-literal"],
	// Account deletion: the user's cascade reaches the book, its closes and PLAN_FUND rows.
	"src/server/services/user-deletion.service.ts": ["user-delete"],
	// planFund: the close-time batch (also called by setup).
	[`${ENV}/month-close.service.ts`]: ["plan-fund-call", "plan-fund-literal"],
	[`${ENV}/book.service.ts`]: ["plan-fund-call"],
	// fundDelta and planFundingIn: limit deltas and the read of a month's funding.
	[`${ENV}/limit-target.ts`]: ["plan-fund-call", "plan-fund-literal"],
	[`${ENV}/limits.service.ts`]: ["plan-fund-call", "plan-fund-literal"],
	// checkMove sorts every kind a phone may keep after a restore; it writes none of them.
	[`${ENV}/kept-movement.ts`]: ["plan-fund-literal"],
	// Legacy migration's first plan funding (topUp) and its check.
	[`${ENV}/legacy-migrate.service.ts`]: ["plan-fund-literal"],
	// The kind in the contract and the domain's movement type, and the doc of the client id.
	"src/lib/schemas/envelope-book.ts": ["plan-fund-literal"],
	"packages/api-contract/src/budget/basics.ts": ["plan-fund-literal"],
	"packages/api-contract/src/budget/book-write.ts": ["plan-fund-literal"],
	"packages/domain/src/envelope/movement.ts": ["plan-fund-literal"],
	// PR1: the pure rows planFund writes (planFundRows) moved here so a device can run them; it writes nothing itself.
	"packages/domain/src/envelope/month-close.ts": ["plan-fund-literal"],
	// The net plan funding of a month per envelope; it reads rows and writes none.
	"packages/domain/src/envelope/plan-funding.ts": ["plan-fund-literal"],
	// PR2: the device close counts a month's PLAN_FUND rows in the settled store and returns the rows the month needs (planFundRows); it writes nothing, and a revision never reaches the funding code (bookMonthClose's tests).
	"packages/engine/src/book-close.ts": ["plan-fund-literal"],
	// PR3: the ids of a close-time funding batch and its rows (planFundBatchId, planFundRowId, the "plan-fund" label); they name records, and write none.
	"packages/crypto/src/month-close.ts": ["plan-fund-call"],
	// PR3: the vault registry's note on entity 5, the budget movement whose schema version 1 is the funding row.
	"packages/crypto/src/vault-entities.ts": ["plan-fund-literal"],
	// PR3: the payload and open-time check of one sealed funding row (readPlanFundRow, planFundRowRecord); they read and build records, and write none.
	"packages/engine/src/month-close-records.ts": ["plan-fund-literal"],
	// PR3: the engine package's exports of the funding row's schema version.
	"packages/engine/src/index.ts": ["plan-fund-literal"],
};

const toRecord = (m: ReadonlyMap<string, readonly Tag[]>) =>
	Object.fromEntries([...m].sort(([a], [b]) => a.localeCompare(b)));

describe("tripwire: the files that write month_close or PLAN_FUND rows", () => {
	it("are exactly the files the plan names (a new path fails here: decide it on purpose)", () => {
		const found = scan(sourceFiles(process.cwd()));
		expect(
			toRecord(found),
			"a file reaches month_close or PLAN_FUND rows that EXPECTED does not list, or a listed file no longer does (a rename or move of a listed file trips this too, on purpose): update EXPECTED and the plan's Paths list",
		).toEqual(toRecord(new Map(Object.entries(EXPECTED))));
	});

	it("the scanner finds each way of writing, so a deleted pattern fails here", () => {
		const probe = (text: string) => [...scan(new Map([["f.ts", text]]))];
		expect(probe("await tx.monthClose.update({})")).toEqual([
			["f.ts", ["close-write"]],
		]);
		expect(probe("await tx.monthClose.createMany({ data })")).toEqual([
			["f.ts", ["close-write"]],
		]);
		expect(probe("await tx.monthClose\n\t.deleteMany({})")).toEqual([
			["f.ts", ["close-write"]],
		]);
		expect(probe('await tx.$executeRaw`DELETE FROM "month_close"`')).toEqual([
			["f.ts", ["close-write"]],
		]);
		expect(probe("await tx.$executeRaw`UPDATE month_close SET x = 1`")).toEqual(
			[["f.ts", ["close-write"]]],
		);
		expect(
			probe("await tx.$executeRaw`UPDATE public.month_close SET x = 1`"),
		).toEqual([["f.ts", ["close-write"]]]);
		expect(
			probe('await tx.$executeRaw`DELETE FROM "public"."month_close"`'),
		).toEqual([["f.ts", ["close-write"]]]);
		expect(probe('await tx["monthClose"].update({})')).toEqual([
			["f.ts", ["close-write"]],
		]);
		expect(probe("await tx.budgetBook.delete({ where })")).toEqual([
			["f.ts", ["book-delete"]],
		]);
		expect(probe("await tx.user.delete({ where })")).toEqual([
			["f.ts", ["user-delete"]],
		]);
		expect(probe('const kind = "PLAN_FUND"')).toEqual([
			["f.ts", ["plan-fund-literal"]],
		]);
		expect(probe("kind: { in: [...MONTH_FUNDING_KINDS] }")).toEqual([
			["f.ts", ["plan-fund-literal"]],
		]);
		expect(probe("await planFund(tx, userId, now)")).toEqual([
			["f.ts", ["plan-fund-call"]],
		]);
		expect(probe("const rows = fundDelta({})")).toEqual([
			["f.ts", ["plan-fund-call"]],
		]);
		// Reads and unrelated names are not writers.
		expect(probe("await tx.monthClose.findMany({})")).toEqual([]);
		expect(probe("const planFundFrom = 1")).toEqual([]);
	});

	it("the search reaches the tree it claims to: the known writers are in what it read", () => {
		const files = sourceFiles(process.cwd());
		for (const file of Object.keys(EXPECTED))
			expect(files.has(file)).toBe(true);
	});

	it("month_close and budget_movement rows cascade from the book, and the book from its creator, so the book and user deletes above delete them", () => {
		const schema = readFileSync(
			join(process.cwd(), "prisma/schema.prisma"),
			"utf8",
		);
		const block = (model: string) => {
			const start = schema.indexOf(`model ${model} {`);
			return schema.slice(start, schema.indexOf("\n}", start));
		};
		for (const model of ["MonthClose", "BudgetMovement"])
			expect(block(model)).toMatch(
				/book\s+BudgetBook\s+@relation\(fields: \[bookId\], references: \[id\], onDelete: Cascade\)/,
			);
		expect(block("BudgetBook")).toMatch(
			/createdBy\s+User\s+@relation\("BudgetBookCreator", fields: \[createdById\], references: \[id\], onDelete: Cascade\)/,
		);
	});
});
