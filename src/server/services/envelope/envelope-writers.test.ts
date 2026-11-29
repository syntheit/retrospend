/**
 * The paths test for envelope writes (AGENTS.md 6.8): every place that
 * creates, updates or deletes an envelope row, and every one that writes its
 * name, found by searching the source. The lists are search results pinned
 * with their reasons, not promises: a new writer fails here until it is added,
 * and the device-edits tranche (slice-device-envelope-edits.md, Revision 2
 * items 3 and 6) holds each one to its version trigger and its name rule.
 *
 * The search is over the production source of src, packages and scripts
 * (no tests, no fixtures). Raw SQL, nested writes through the book, and the
 * foreign keys that change an envelope when another row goes are searched too.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { REPO_ROOT } from "../../../test/uiRules/paths";

const SKIP_DIR = new Set(["node_modules", "generated", ".next", "migrations"]);
const TEST_FILE = /\.test\.tsx?$|test-support|test-fixtures|-fixture\.ts$/;

function sourceFiles(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) {
			return SKIP_DIR.has(entry.name) ||
				entry.name === "__tests__" ||
				entry.name === "test"
				? []
				: sourceFiles(path);
		}
		return /\.tsx?$/.test(entry.name) && !TEST_FILE.test(entry.name)
			? [path]
			: [];
	});
}

const SOURCE = ["src", "packages", "scripts"].flatMap((d) =>
	sourceFiles(join(REPO_ROOT, d)).map((path) => ({
		file: relative(REPO_ROOT, path),
		text: readFileSync(path, "utf8")
			// Comments out of the way, so prose that names a call is not one.
			.replace(/\/\*[\s\S]*?\*\//g, "")
			.replace(/(^|[^:])\/\/[^\n]*/g, "$1"),
	})),
);

/** The text inside the parentheses that open at `open`. */
function argsOf(text: string, open: number): string {
	let depth = 0;
	for (let i = open; i < text.length; i++) {
		if (text[i] === "(") depth++;
		else if (text[i] === ")" && --depth === 0) return text.slice(open + 1, i);
	}
	throw new Error("unbalanced call");
}

const OPS = "create|createMany|update|updateMany|delete|deleteMany|upsert";

interface Write {
	file: string;
	op: string;
	/** The call's `data` names an envelope name. */
	name: boolean;
}

/** Every `<client>.envelope.<write>(...)` call, with whether its data holds `name`. */
function envelopeWrites(): Write[] {
	const found: Write[] = [];
	for (const { file, text } of SOURCE)
		for (const m of text.matchAll(
			new RegExp(`\\.envelope\\.(${OPS})\\s*\\(`, "g"),
		)) {
			const args = argsOf(text, (m.index ?? 0) + m[0].length - 1);
			const data = args.search(/\bdata\s*:/);
			found.push({
				file,
				op: m[1] as string,
				name: data >= 0 && /\bname\b/.test(args.slice(data)),
			});
		}
	return found;
}

const label = (w: Write) => `${w.file} ${w.op}${w.name ? " +name" : ""}`;

describe("every writer of an envelope row", () => {
	/**
	 * Why each is here (what it writes), by file. Each line is one call.
	 * envelope services: the edit, undo and combine paths the tranche adds
	 * versions to; the rest write a column of an envelope as a side effect of
	 * another feature (a recurring expense or an account going away, a debt's
	 * terms, a style switch, a Limits edit, the first setup, the legacy import).
	 */
	const EXPECTED: Record<string, string[]> = {
		// An account that is deleted detaches its envelopes (Wealth link and debt bill) and restores them on undo.
		"src/server/services/accounts/delete-snapshot.ts": [
			"updateMany",
			"updateMany",
		],
		// The setup writes every envelope at once, name included.
		"src/server/services/envelope/book.service.ts": ["createMany +name"],
		// The undo of an edit: a created envelope is deleted or archived; update puts back name, group, order, archive, sweeps and targets.
		"src/server/services/envelope/change-undo.service.ts": [
			"delete",
			"update",
			"update +name",
			"update",
			"updateMany",
			"update",
			"update +name",
		],
		// Combine: archives a source, resets a sweep, writes the stayer's target and name, archives the others.
		"src/server/services/envelope/combine.service.ts": [
			"update",
			"update",
			"update +name",
			"updateMany",
		],
		// Add and edit: create takes the name; update writes name and group.
		"src/server/services/envelope/crud.service.ts": [
			"create +name",
			"update +name",
		],
		// A debt's terms rewrite its bill envelope's target.
		"src/server/services/envelope/debt.service.ts": ["update", "update"],
		// The legacy import writes the converted target.
		"src/server/services/envelope/legacy-migrate.service.ts": ["update"],
		// A Limits edit writes the limit as a target, and its undo puts it back.
		"src/server/services/envelope/limits.service.ts": ["update", "update"],
		// Setup writes the sweeps once every envelope has an id.
		"src/server/services/envelope/setup-p5.ts": ["update"],
		// A style switch changes the leftover rule of Monthly envelopes, and its undo puts it back.
		"src/server/services/envelope/style.service.ts": ["update", "update"],
		// setTarget and its undo (restoreTarget).
		"src/server/services/envelope/target.service.ts": ["update", "update"],
		// Deleting a recurring expense detaches the bills that followed it.
		"src/server/services/recurring-delete.mutation.ts": [
			"updateMany",
			"updateMany",
		],
	};

	it("is the pinned list of call sites, found by searching the source", () => {
		const expected = Object.entries(EXPECTED).flatMap(([file, ops]) =>
			ops.map((op) => `${file} ${op}`),
		);
		expect(envelopeWrites().map(label).sort()).toEqual(expected.sort());
	});

	it("includes no write of an envelope row through raw SQL, nested writes or an unscanned folder", () => {
		const raw = SOURCE.filter(({ text }) =>
			/\b(UPDATE|INSERT\s+INTO|DELETE\s+FROM)\s+(public\.)?"?envelope"?[\s(]/i.test(
				text,
			),
		).map((s) => s.file);
		expect(raw).toEqual([]);
		const nested = SOURCE.filter(({ text }) =>
			/\benvelopes?\s*:\s*\{\s*(create|createMany|update|updateMany|upsert|delete|deleteMany|connectOrCreate)\b/.test(
				text,
			),
		).map((s) => s.file);
		expect(nested).toEqual([]);
		// The scan reads the three roots the app's code lives in; the mobile app has no database.
		for (const { file } of SOURCE)
			expect(file).toMatch(/^(src|packages|scripts)\//);
	});
});

describe("every writer of an envelope name", () => {
	it("is create, update, the undo of a rename, the undo and the call of a combine, and the setup", () => {
		// Rename-by-presence (slice Revision 2 item 3) increments a version at each of these.
		expect(
			envelopeWrites()
				.filter((w) => w.name)
				.map(label)
				.sort(),
		).toEqual(
			[
				"src/server/services/envelope/book.service.ts createMany +name",
				// Undo of a rename (UPDATE) and the undo of a combine (MERGE) put the stored name back.
				"src/server/services/envelope/change-undo.service.ts update +name",
				"src/server/services/envelope/change-undo.service.ts update +name",
				"src/server/services/envelope/combine.service.ts update +name",
				"src/server/services/envelope/crud.service.ts create +name",
				"src/server/services/envelope/crud.service.ts update +name",
			].sort(),
		);
	});
});

describe("the foreign keys that change an envelope when another row goes", () => {
	/** The Envelope model's relations, from the schema: the column and its onDelete. */
	function relations() {
		const schema = readFileSync(
			join(REPO_ROOT, "prisma", "schema.prisma"),
			"utf8",
		);
		const model = /\nmodel Envelope \{([\s\S]*?)\n\}/.exec(schema)?.[1] ?? "";
		return [...model.matchAll(/@relation\([^)]*fields:\s*\[(\w+)[^)]*\)/g)]
			.map((m) => [m[1], /onDelete:\s*(\w+)/.exec(m[0])?.[1] ?? "default"])
			.sort();
	}

	it("are the book (cascade), the group, a followed recurring expense, a followed debt, a Wealth account and a sweep target", () => {
		expect(relations()).toEqual(
			[
				["bookId", "Cascade"],
				["groupId", "default"],
				["leftoverSweepToId", "NoAction"],
				["targetLiabilityId", "default"],
				["targetTemplateId", "default"],
				["wealthAccountId", "default"],
			].sort(),
		);
	});
});
