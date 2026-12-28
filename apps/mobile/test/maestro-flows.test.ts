/**
 * @jest-environment node
 */
import { spawnSync } from "node:child_process";
import {
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keyId, rowId, TEST_IDS } from "../src/lib/testIds";

// A flow finds controls by id. An id that is not in src/lib/testIds.ts is a
// control the app does not name, so a rename must break `pnpm check` and not
// a nightly run (maestro-plan.md 2.1).
const maestro = join(__dirname, "..", "maestro");

function yamlFiles(dir: string): string[] {
	return readdirSync(dir).flatMap((name) => {
		const path = join(dir, name);
		if (statSync(path).isDirectory()) return yamlFiles(path);
		return name.endsWith(".yaml") ? [path] : [];
	});
}

const known = new Set<string>(
	Object.values(TEST_IDS).flatMap((group) => Object.values(group)),
);
const KEYS = [
	"0",
	"1",
	"2",
	"3",
	"4",
	"5",
	"6",
	"7",
	"8",
	"9",
	"delete",
	"decimal",
];
for (const key of KEYS) known.add(keyId(key));

/** Every `id: <value>` a flow uses, with the file it is in. */
function idsIn(file: string): string[] {
	return (
		[...readFileSync(file, "utf8").matchAll(/^\s*id:\s*["']?([^"'\s#]+)/gm)]
			.map((match) => match[1] as string)
			// Row ids carry an entity id the flow gets at run time.
			.filter((id) => !id.includes("${"))
	);
}

describe("the Maestro flows", () => {
	const files = yamlFiles(maestro);

	it("exist", () => {
		expect(files.length).toBeGreaterThan(4);
	});

	it.each(files.map((file) => [file.slice(maestro.length + 1), file]))(
		"%s uses only ids the app names",
		(_name, file) => {
			const unknown = idsIn(file as string).filter(
				(id) => !known.has(id) && !id.startsWith(rowId("activity", "")),
			);
			expect(unknown).toEqual([]);
		},
	);
});

// A flow names our own words by their key in the catalog, so a new wording
// changes no flow and a key that went is noticed here.
describe("the words of the flows", () => {
	let words: unknown;
	beforeAll(() => {
		const dir = mkdtempSync(join(tmpdir(), "rs-words-"));
		try {
			const out = join(dir, "words.js");
			const made = spawnSync("node", [join(maestro, "words.mjs"), out], {
				encoding: "utf8",
			});
			expect(made.stderr).toBe("");
			words = JSON.parse(
				readFileSync(out, "utf8").replace(/^output\.words = |;\n$/g, ""),
			);
		} finally {
			rmSync(dir, { recursive: true });
		}
	});
	const at = (key: string) =>
		key
			.split(".")
			.reduce<unknown>(
				(tree, part) => (tree as Record<string, unknown> | undefined)?.[part],
				words,
			);
	const sources = [
		...yamlFiles(maestro),
		join(maestro, "_common/recovery-key.js"),
	];

	it("are all in the catalogs", () => {
		const keys = sources.flatMap((file) =>
			[
				...readFileSync(file, "utf8").matchAll(
					/output\.words\.([\w.]+?)(?=\.replace\(|[^\w.])/g,
				),
			].map((match) => match[1] as string),
		);
		expect(keys.length).toBeGreaterThan(20);
		expect(keys.filter((key) => typeof at(key) !== "string")).toEqual([]);
	});

	it("are never written out in a flow", () => {
		// "Not Now" is a button of iOS.
		const written = sources.flatMap((file) =>
			[
				...readFileSync(file, "utf8").matchAll(
					/^[\s-]*(?:tapOn|visible|notVisible|text|assertVisible):[ \t]+["']?([^\n]*[A-Za-z][^\n]*)$/gm,
				),
			]
				.map((match) => (match[1] as string).replace(/["']$/, ""))
				.filter((text) => !text.startsWith("${") && text !== "Not Now"),
		);
		expect(written).toEqual([]);
	});

	it("are patterns that fit the text on the screen", () => {
		const texts = (tree: unknown, key: string): [string, string][] =>
			typeof tree === "string"
				? [[key, tree]]
				: Object.entries(tree as object).flatMap(([part, value]) =>
						texts(value, `${key}.${part}`),
					);
		const catalogs = join(maestro, "../../../packages/i18n/messages/en");
		const all = ["mobile", "protection"].flatMap((name) =>
			texts(
				JSON.parse(readFileSync(join(catalogs, `${name}.json`), "utf8")),
				name,
			),
		);
		// A placeholder is filled in, and the marks of a sentence are only marks.
		expect(
			all.filter(([key, text]) => !new RegExp(`^${at(key)}$`, "s").test(text)),
		).toEqual([]);
		expect(
			all.filter(
				([key, text]) => /[.?]$/.test(text) && !/\\[.?]$/.test(String(at(key))),
			),
		).toEqual([]);
	});
});
