import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { places } from "@/features/search/rules";
import { SETTINGS_SCREENS } from "@/layout/pushedHeader";
import { PUSH_CHANNELS, PUSH_KINDS, textKeyOf } from "@/push/kinds";
import { loadMessages, SUPPORTED_LOCALES } from "./i18n";

// Every message key the phone's code asks for must be in the catalogs the
// phone loads (i18n.ts lists them by hand). A missing one is a red box in a
// debug build; a release build shows, or stores, the key itself.

const APP = join(__dirname, "../..");
const REPO = join(APP, "../..");
const MESSAGES = join(REPO, "packages/i18n/messages");

function sources(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		if (entry.isDirectory())
			return entry.name === "__tests__" ? [] : sources(path);
		return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)
			? [path]
			: [];
	});
}
const read = (path: string) => ({
	file: path.slice(REPO.length + 1),
	text: readFileSync(path, "utf8"),
});
const json = (path: string) =>
	JSON.parse(readFileSync(join(MESSAGES, path), "utf8")) as object;

const APP_FILES = ["src", "app"]
	.flatMap((dir) => sources(join(APP, dir)))
	.map(read);

/** The workspace packages the app is built from, as its package.json names them. */
const PACKAGES = Object.keys(
	(
		JSON.parse(readFileSync(join(APP, "package.json"), "utf8")) as {
			dependencies: Record<string, string>;
		}
	).dependencies,
)
	.filter((name) => name.startsWith("@retrospend/"))
	.map((name) => join(REPO, "packages", name.split("/")[1] as string, "src"));

/** Server files whose keys go to the phone as data, for it to look up. */
const SENT = ["presets.ts", "presets-p5.ts"].map((name) =>
	join(REPO, "src/server/services/envelope", name),
);

/** Every message's full key. */
function leaves(tree: object, prefix = ""): string[] {
	return Object.entries(tree).flatMap(([key, value]) =>
		typeof value === "string"
			? [prefix + key]
			: leaves(value as object, `${prefix}${key}.`),
	);
}

const phone = new Set(leaves(loadMessages("en")));
/** Every message there is, also in the feature files the phone does not load. */
const everywhere = new Set([
	...leaves(json("en.json")),
	...readdirSync(join(MESSAGES, "en")).flatMap((file) =>
		leaves(json(`en/${file}`), `${file.replace(".json", "")}.`),
	),
]);
const hasUnder = (space: string) =>
	[...phone].some((key) => key.startsWith(`${space}.`));

const lineOf = (text: string, at: number) =>
	text.slice(0, at).split("\n").length;
/** The quoted words of a piece of source, without the ones it compares with. */
const quoted = (text: string) =>
	[...text.matchAll(/(?<!== )["']([\w.-]+)["']/g)].map((m) => m[1] as string);

// A translator by name: `t = useTranslations("ns")`, a root one (no namespace,
// or makeTranslator outside React), or a parameter of the type Translate.
const DECL =
	/(?:const|let)\s+(\w+)\s*=\s*(?:useTranslations|makeTranslator)\(([^)]*)\)(?!\()|(\w+)\??:\s*Translate\b/g;
// t("key"), t.rich("key") and t(`part.${of}.it`).
const CALL =
	/(?<![\w.])(\w+)(?:\.(?:rich|markup))?\(\s*(?:(["'])([\w.-]+)\2|`([^`]*)`)(?=\s*[,)])/g;
// useTranslations("ns")("key"), called on the spot.
const AT_ONCE =
	/(?:useTranslations|makeTranslator)\(([^)]*)\)\(\s*(["'])([\w.-]+)\2/g;
const SPACE = /useTranslations\(([^)]*)\)/g;
const PART = /\$\{[^}]*\}/;

/** Whether some message fits a key; a `${part}` stands for anything. */
function fits(key: string): boolean {
	if (!PART.test(key)) return phone.has(key);
	const pattern = key
		.split(PART)
		.map((part) => part.replaceAll(".", "\\."))
		.join(".+");
	const whole = new RegExp(`^${pattern}$`);
	return [...phone].some((one) => whole.test(one));
}

/** The keys asked for in one source file that the phone has no message for. */
function missingIn(text: string): { line: number; key: string }[] {
	const missing: { line: number; key: string }[] = [];
	const spacesOf = (args = "") => {
		const named = quoted(args);
		return named.length === 0 ? [""] : named;
	};
	const ask = (at: number, spaces: string[], key: string) => {
		const keys = spaces.map((space) => (space ? `${space}.${key}` : key));
		// A ternary namespace names several; the key must exist in one.
		if (!keys.some(fits))
			missing.push({ line: lineOf(text, at), key: keys[0] as string });
	};
	const decls = [...text.matchAll(DECL)].map((m) => ({
		name: (m[1] ?? m[3]) as string,
		at: m.index ?? 0,
		spaces: spacesOf(m[2]),
	}));
	for (const call of text.matchAll(CALL)) {
		const at = call.index ?? 0;
		const decl = decls.filter((d) => d.name === call[1] && d.at < at).pop();
		if (decl) ask(at, decl.spaces, (call[3] ?? call[4]) as string);
	}
	for (const call of text.matchAll(AT_ONCE))
		ask(call.index ?? 0, spacesOf(call[1]), call[3] as string);
	for (const use of text.matchAll(SPACE))
		for (const space of quoted(use[1] ?? ""))
			if (!hasUnder(space))
				missing.push({ line: lineOf(text, use.index ?? 0), key: space });
	return missing;
}

/** Full keys written as constants, of messages the phone does not load. */
const notLoadedIn = (text: string) =>
	quoted(text).filter((key) => everywhere.has(key) && !phone.has(key));

describe("the phone's message keys", () => {
	it("has a message for every key the app's code asks a translator for", () => {
		const missing = APP_FILES.flatMap(({ file, text }) =>
			missingIn(text).map(({ line, key }) => `${file}:${line} ${key}`),
		);
		expect(missing).toEqual([]);
	});

	it("loads every message a constant names, in the app, its packages and what the server sends it", () => {
		const files = [
			...APP_FILES,
			...PACKAGES.flatMap(sources).map(read),
			...SENT.map(read),
		];
		const missing = files.flatMap(({ file, text }) =>
			notLoadedIn(text).map((key) => `${file} ${key}`),
		);
		expect(missing).toEqual([]);
	});

	it("has a message for every key kept in a table", () => {
		const kinds = Object.keys(PUSH_KINDS) as (keyof typeof PUSH_KINDS)[];
		const texts = kinds.flatMap((kind) => [
			textKeyOf(kind, "in"),
			textKeyOf(kind, "out"),
		]);
		const keys = [
			...SETTINGS_SCREENS.flatMap(({ title, ns }) =>
				title ? [`mobile.${ns ?? "settings"}.${title}`] : [],
			),
			...places().map(({ label }) => `mobile.search.places.${label}`),
			...PUSH_CHANNELS.flatMap((id) => [
				`mobile.push.channel.${id}.name`,
				`mobile.push.channel.${id}.description`,
			]),
			...texts.flatMap((key) => [`push.${key}.title`, `push.${key}.body`]),
		];
		expect(keys.filter((key) => !phone.has(key))).toEqual([]);
	});

	// English fills a gap without a word, so a locale's own files are compared.
	it.each(SUPPORTED_LOCALES)("%s loads its own words", (locale) => {
		const messages = loadMessages(locale) as unknown as Record<string, object>;
		for (const name of ["envelope", "mobile", "protection", "push"])
			expect(messages[name]).toMatchObject(json(`${locale}/${name}.json`));
		expect(messages).toMatchObject(json(`${locale}.json`));
	});

	it("sees a missing key however it is asked for", () => {
		const found = (text: string) => missingIn(text).map(({ key }) => key);
		const part = "$" + "{key}";
		expect(found('makeTranslator()("budgetSheets.splits.x")')).toEqual([
			"budgetSheets.splits.x",
		]);
		expect(found('const t = makeTranslator();\nt("nowhere.at")')).toEqual([
			"nowhere.at",
		]);
		expect(found(`f(t: Translate) { t(\`push.${part}.nowhere\`) }`)).toEqual([
			`push.${part}.nowhere`,
		]);
		expect(found('const t = useTranslations("mobile.tabs");\nt("x")')).toEqual([
			"mobile.tabs.x",
		]);
		expect(found('useTranslations("budgetSheets.splits")')).toEqual([
			"budgetSheets.splits",
		]);
		expect(notLoadedIn('const KEY = "budgetSheets.splits.title";')).toEqual([
			"budgetSheets.splits.title",
		]);
	});
});
