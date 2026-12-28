import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { escapeLike } from "./escape-like";

const ROOT = join(__dirname, "../../..");

/**
 * Lookups that may pass the text on as it is, by file and column: each reads
 * only the caller's own expenses, or shared ones they are a participant of
 * (in the same where), so a wildcard can never reach a row they cannot see.
 */
const OWN_ROWS_ONLY = [
	"src/server/services/title-suggestions.service.ts description",
	"src/server/services/title-suggestions.service.ts title",
];

/** The object literal around `at`, as [start, end) in `code`. */
function objectAround(code: string, at: number): [number, number] {
	let depth = 0;
	let start = at;
	while (start > 0 && depth < 1) {
		start--;
		if (code[start] === "}") depth--;
		if (code[start] === "{") depth++;
	}
	depth = 1;
	let end = start + 1;
	while (end < code.length && depth > 0) {
		if (code[end] === "{") depth++;
		if (code[end] === "}") depth--;
		end++;
	}
	return [start, end];
}

const FILTER_KEY =
	/\b(?:equals|contains|startsWith|endsWith)(?=\s*[:,}])/g;

/** The columns `code` matches with a `mode`, without the escape. */
function unescapedColumns(code: string): string[] {
	const out: string[] = [];
	for (const { index } of code.matchAll(FILTER_KEY)) {
		const [start, end] = objectAround(code, index);
		if (!/\bmode\b/.test(code.slice(start, end))) continue;
		// Escaped, or the type of such a filter.
		if (/^\w+:\s*(?:escapeLike\(|string\b)/.test(code.slice(index))) continue;
		out.push(/(\w+)\W*$/.exec(code.slice(0, start))?.[1] ?? "?");
	}
	return out;
}

const sources = readdirSync(join(ROOT, "src"), {
	recursive: true,
	withFileTypes: true,
})
	.filter((f) => f.isFile() && /(?<!\.test)\.tsx?$/.test(f.name))
	.map((f) => join(f.parentPath, f.name))
	// The rule's own file only talks about such a filter.
	.filter((path) => path !== join(__dirname, "escape-like.ts"));

describe("escapeLike", () => {
	it("escapes the wildcards and the escape character, nothing else", () => {
		expect(escapeLike("a_b%c\\d")).toBe("a\\_b\\%c\\\\d");
		expect(escapeLike("Ana.López+1@mail.test")).toBe("Ana.López+1@mail.test");
	});
});

describe("case-insensitive filters in the source", () => {
	it("is recognized in every way of writing it", () => {
		expect(
			unescapedColumns(`
				{ email: { equals: q, mode: "insensitive" } }
				{ username: { mode: Prisma.QueryMode.insensitive, equals: f({ q }) } }
				{ name: {
					equals,
					mode,
				} }
				{ title: { contains: q, mode: "insensitive" } }
				{ email: { equals: escapeLike(q), mode: "insensitive" } }
				type Filter = { email: { equals: string; mode: "insensitive" } };
				{ amount: { equals: q } }`),
		).toEqual(["email", "username", "name", "title"]);
	});

	it("always escapes the text, except on rows the caller can see", () => {
		const found = sources.flatMap((path) =>
			unescapedColumns(readFileSync(path, "utf8")).map(
				(column) => `${relative(ROOT, path)} ${column}`,
			),
		);
		expect(found.sort()).toEqual(OWN_ROWS_ONLY);
	});
});
