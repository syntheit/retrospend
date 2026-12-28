#!/usr/bin/env node
// Which jobs a change needs. The one place that says so: ci.yml asks it before
// anything runs and again at the end, where a job it asked for must have
// passed. No dependencies, so it runs before the install.
//
//   node .github/scripts/pick-jobs.mjs pick [--base <commit> | --green <file>] [--bundled <file>]
//   node .github/scripts/pick-jobs.mjs verdict      PICKED and NEEDS from the workflow
//
// --green is GitHub's list of this workflow's runs, newest first: the change is
// all that came after the first green one this commit stands on, so what a red or a
// cancelled run left untested is tested by the next.
//
// Fails closed: a path no rule names, or no commit to compare with, means
// every job.
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** `words` is the two-minute part of `check`, for a change that needs no more. `phones` is mobile.yml. */
export const JOBS = /** @type {const} */ ([
	"words",
	"check",
	"pg",
	"pg-sealed",
	"build",
	"docker",
	"mobile",
	"sidecar",
	"e2e",
	"e2e-sealed",
	"visual",
	"phones",
]);
/** @typedef {typeof JOBS[number]} Job */
/** @type {readonly Job[]} */
export const EVERYTHING = JOBS.filter((job) => job !== "words");

/** Text only a person reads. */
const WORDS = /^(docs\/|\.github\/ISSUE_TEMPLATE\/|LICENSE$)|\.md$/;

/**
 * Words in a path that put it near the encryption, the keys, the vault, sync,
 * migrations or signing in. A name too many costs minutes; one too few would
 * let a change there skip a suite. Each has a file that only it catches
 * (src/test/ci/pick-jobs.test.ts names it).
 */
export const NEAR = [
	"(en|de)?crypt.*",
	"cipher.*",
	"(un)?seal.*",
	"protect.*",
	"vaults?",
	"keys?",
	"keyed",
	"sync.*",
	"device",
	"engine",
	"auth(n|z|enticat.*|oriz.*)?",
	"passwords?",
	"credentials?",
	"secrets?",
	"sessions?",
	"tokens?",
	"factor",
	"recover.*",
	"turned",
	"k9",
	"migrat.*",
	"rls",
	"privileges?",
	"owner",
	"access",
	"scopes?",
	"backup",
	"restore",
	"wipe",
	"db",
	"login",
	"unlock",
	"admin",
	"guest",
	"claim",
	"invite.*",
	"trpc",
	"security",
	"csp",
	"principal",
];
const NEAR_WORD = new RegExp(`^(${NEAR.join("|")})$`);
/** The same for names of more than one word. */
export const NEAR_NAMES = [
	/^src\/proxy\.ts$/,
	/sign-?(in|up|out)/i,
	/turn-?o(n|ff)/i,
];

/** @param {string} path */
export function nearEncryption(path) {
	const words = path
		.replace(/([a-z0-9])([A-Z])/g, "$1-$2")
		.toLowerCase()
		.split(/[^a-z0-9]+/);
	return (
		NEAR_NAMES.some((name) => name.test(path)) ||
		words.some((word) => NEAR_WORD.test(word))
	);
}

const isCatalog = (/** @type {string} */ path) =>
	path.startsWith("packages/i18n/messages/");
/**
 * The languages whose texts tests hold word for word. Beside English that is
 * push/message.test.ts (German, French, Argentine Spanish), worker.pg.test.ts
 * (German, Argentine Spanish), notice-read-time.pg.test.ts (Spanish) and the
 * phone's i18n and system-surfaces tests (Argentine Spanish): what went red on
 * 2026-12-27 with every text but the English ones changed.
 */
const HELD = /^packages\/i18n\/messages\/(en|es|es-AR|de|fr)(\/|\.json$)/;
/** Those the browser tests see: one of their people uses Argentine Spanish. */
const ON_THE_PAGE = /^packages\/i18n\/messages\/(en|es-AR)(\/|\.json$)/;
/** The texts the server words itself; the Postgres suite reads them as sent. */
const SENT = /^packages\/i18n\/messages\/[^/]+\/(notificationText|push)\.json$/;

/** Every text of a catalog under its key. @param {unknown} tree @param {string} at @returns {[string, string][]} */
const textsOf = (tree, at = "") =>
	tree && typeof tree === "object"
		? Object.entries(tree).flatMap(([key, value]) =>
				textsOf(value, `${at}.${key}`),
			)
		: [[at, String(tree)]];

/** @typedef {{ type: number; value?: unknown; children?: Node[]; options?: Record<string, { value: Node[] }> }} Node of a parsed message */

/** What a message puts on the page as it stands: each piece, of every branch. @param {Node[]} nodes @returns {string[]} */
const literals = (nodes) =>
	nodes.flatMap(({ type, value, children, options }) => [
		...(type === 0 ? [String(value)] : []),
		...literals(children ?? []),
		...Object.values(options ?? {}).flatMap((branch) => literals(branch.value)),
	]);

/**
 * What a change of message catalogs reaches beyond the catalogs. A key that
 * came or went is looked up by code, and a text in a language that tests hold
 * is in one of them: check and the phone's tests. What the server sends is in
 * the Postgres suite. When such a text is gone and
 * a piece of it stands in the browser tests, they look for it on the page: the
 * browser jobs. The phone's flows hold no text of ours
 * (apps/mobile/test/maestro-flows.test.ts).
 * @param {readonly { path: string; before: string | null; after: string | null }[]} catalogs null: no such file
 * @param {string} browserTests the source of e2e/
 * @param {((message: string) => Node[]) | null} parse the ICU parser; null
 *   before the packages are there, and then any text might stand in them
 * @returns {Job[]}
 */
export function catalogChange(catalogs, browserTests, parse) {
	/** @type {Set<Job>} */
	const jobs = new Set();
	const page = browserTests.toLowerCase();
	/** @param {string} text */
	const stands = (text) =>
		!parse ||
		literals(parse(text))
			.map((piece) => piece.trim().toLowerCase())
			.some((piece) => /\p{L}/u.test(piece) && page.includes(piece));
	for (const { path, before, after } of catalogs) {
		const was = new Map(textsOf(JSON.parse(before ?? "{}")));
		const is = new Map(textsOf(JSON.parse(after ?? "{}")));
		if (
			HELD.test(path) ||
			was.size !== is.size ||
			[...was.keys()].some((key) => !is.has(key))
		)
			jobs.add("check").add("mobile");
		if (SENT.test(path)) jobs.add("check").add("pg").add("pg-sealed");
		if (!ON_THE_PAGE.test(path)) continue;
		if ([...was].some(([key, text]) => is.get(key) !== text && stands(text)))
			jobs.add("e2e").add("e2e-sealed");
	}
	return [...jobs];
}

/** @type {readonly Job[]} */
const WEB = [
	"check",
	"pg",
	"pg-sealed",
	"build",
	"docker",
	"e2e",
	"e2e-sealed",
	"visual",
];

/**
 * The first rule that fits a path decides.
 * @type {readonly { name: string; fits: (path: string) => boolean; jobs: readonly Job[] }[]}
 */
export const RULES = [
	// A Go test and a Postgres test, both in that job, run the steps of this page.
	{
		name: "restore steps",
		fits: (p) => p === "docs/self-hosting.md",
		jobs: ["words", "sidecar"],
	},
	// And what its texts and keys ask for, catalogChange below.
	{ name: "catalog", fits: isCatalog, jobs: ["words"] },
	{ name: "words", fits: (p) => WORDS.test(p), jobs: ["words"] },
	// The phone's tests compare their flags and version with these. Before the next
	// rule: public/images/crypto holds the icons of coins.
	{
		name: "read by phone tests",
		fits: (p) => p.startsWith("public/") || p === "src/lib/version.ts",
		jobs: [...WEB, "mobile"],
	},
	{ name: "near the encryption", fits: nearEncryption, jobs: EVERYTHING },
	// Built from everything, or what the other jobs are built with.
	{
		name: "shared by all",
		fits: (p) =>
			/^(\.github|packages|patches|prisma|scripts)\//.test(p) ||
			/^(Dockerfile|\.dockerignore|\.npmrc|\.env\.example|docker-[^/]+|package\.json|pnpm-[^/]+|tsconfig\.json|(next|postcss)\.config\.js|(prisma|vitest|vitest\.pg)\.config\.ts)$/.test(
				p,
			),
		jobs: EVERYTHING,
	},
	{
		name: "phone tests",
		fits: (p) =>
			/^apps\/mobile\/(test|maestro)\//.test(p) ||
			/^apps\/mobile\/.*\.test\.tsx?$/.test(p),
		jobs: ["check", "mobile"],
	},
	{
		name: "phone",
		fits: (p) => p.startsWith("apps/mobile/"),
		jobs: ["check", "mobile", "phones"],
	},
	{
		name: "sidecar",
		fits: (p) => p.startsWith("sidecar/"),
		jobs: ["check", "sidecar", "docker"],
	},
	{
		name: "browser tests",
		fits: (p) => p.startsWith("e2e/") || p === "playwright.config.ts",
		jobs: ["check", "e2e", "e2e-sealed", "visual"],
	},
	{
		name: "server and web",
		fits: (p) => p.startsWith("src/"),
		jobs: WEB,
	},
	{
		name: "a developer's machine",
		fits: (p) =>
			/^(\.claude|nix)\//.test(p) ||
			/^(flake\.(nix|lock)|\.envrc|\.mcp\.json|\.gitignore|biome\.jsonc|components\.json)$/.test(
				p,
			),
		jobs: ["check"],
	},
];

/** @param {string} path */
export const ruleOf = (path) => RULES.find((rule) => rule.fits(path));

/** Code that is built into the phone app only if its bundler says so. */
const MAYBE_BUNDLED = /^src\//;

/**
 * @param {readonly string[]} files
 * @param {ReadonlySet<string> | null} bundled what the bundler builds into the
 *   phone app (packages/device-server/inputs.ts); null when nobody asked it,
 *   and then any code of the server might be
 * @param {readonly Job[] | null} catalog what catalogChange says; null when
 *   nobody read the catalogs, and then all it could say
 * @returns {{ jobs: Job[]; why: Record<string, string>; askBundler: boolean }}
 */
export function pick(files, bundled = null, catalog = null) {
	/** @type {Map<Job, string>} */
	const why = new Map();
	/** @param {readonly Job[]} jobs @param {string} reason */
	const need = (jobs, reason) => {
		for (const job of jobs) if (!why.has(job)) why.set(job, reason);
	};
	const open = [];
	for (const file of files) {
		const rule = ruleOf(file);
		need(rule?.jobs ?? EVERYTHING, `${file} (${rule?.name ?? "no rule"})`);
		if (MAYBE_BUNDLED.test(file)) open.push(file);
		if (isCatalog(file))
			need(
				catalog ?? ["check", "pg", "pg-sealed", "mobile", "e2e", "e2e-sealed"],
				`${file} (a key, or a text that tests hold)`,
			);
	}
	const already = why.has("phones") && why.has("mobile");
	for (const file of open)
		if (!bundled || bundled.has(file))
			need(["mobile", "phones"], `${file} (built into the phone app)`);
	// Its tests are among those of `check`.
	if (why.has("check")) why.delete("words");
	return {
		jobs: JOBS.filter((job) => why.has(job)),
		why: Object.fromEntries(why),
		askBundler: !bundled && open.length > 0 && !already,
	};
}

/**
 * What the last job says: every job picked has passed, and every other one was
 * skipped. Cancelled, missing or run without being picked is a failure.
 * @param {readonly string[]} picked
 * @param {Record<string, { result?: string } | undefined>} needs `needs` of the workflow
 * @returns {string[]} what is wrong; empty when all is well
 */
export function verdict(picked, needs) {
	const wrong = [];
	if (needs.pick?.result !== "success")
		wrong.push(`pick: ${needs.pick?.result ?? "missing"}`);
	for (const job of picked)
		if (!JOBS.some((known) => known === job)) wrong.push(`${job}: no such job`);
	for (const job of JOBS) {
		const result = needs[job]?.result ?? "missing";
		const wanted = picked.includes(job) ? "success" : "skipped";
		if (result !== wanted) wrong.push(`${job}: ${result}, not ${wanted}`);
	}
	return wrong;
}

/** @param {string[]} args */
const git = (...args) =>
	execFileSync("git", args, {
		encoding: "utf8",
		maxBuffer: 1 << 28,
		stdio: ["ignore", "pipe", "pipe"],
	});

/** @param {string} base @param {string} head */
export const changed = (base, head) =>
	// Without rename detection, or a file moved out of a folder hides there.
	git("diff", "--no-renames", "--name-only", "-z", base, head)
		.split("\0")
		.filter(Boolean);

/**
 * The commits whose run may stand for "all of this was tested", newest first.
 * Only a run on a branch of this repository, started by a push, the clock or a
 * person who may write here. A pull request never counts, a fork's least of
 * all: it brings its own workflow, and names its branch as it likes.
 * @param {{ workflow_runs?: { event?: string; conclusion?: string | null; head_sha?: string; head_repository?: { full_name?: string } | null }[] }} answer of GitHub, for one workflow
 * @param {string} repository owner/name
 */
export const greenCommits = (answer, repository) =>
	(answer.workflow_runs ?? [])
		.filter(
			(run) =>
				["push", "schedule", "workflow_dispatch"].includes(run.event ?? "") &&
				run.head_repository?.full_name === repository &&
				run.conclusion === "success",
		)
		.flatMap((run) => run.head_sha ?? []);

/** The first commit of the list that `head` stands on. @param {readonly string[]} commits @param {string} head */
export const standsOn = (commits, head) =>
	commits.find((commit) => {
		try {
			git("merge-base", "--is-ancestor", commit, head);
			return true;
		} catch {
			// Not an ancestor, or not a commit of this checkout.
			return false;
		}
	});

/** @param {string} name */
const optionOf = (name) => {
	const at = process.argv.indexOf(name);
	return at < 0 ? undefined : process.argv[at + 1];
};
/** @param {string} line */
const tell = (line) => {
	console.log(line);
	const page = process.env.GITHUB_STEP_SUMMARY;
	if (page) appendFileSync(page, `${line}\n`);
};

/** GitHub's answer in `file`; no answer is no green commit. @param {string} file */
function readGreen(file) {
	const answer = readFileSync(file, "utf8").trim();
	const repository = process.env.GITHUB_REPOSITORY;
	return answer && repository
		? greenCommits(JSON.parse(answer), repository)
		: [];
}

/** The app's own ICU parser, once the packages are installed. */
const icuParser = () =>
	import("@formatjs/icu-messageformat-parser").then(
		({ parse }) =>
			/** @param {string} message */
			(message) =>
				/** @type {Node[]} */ (parse(message)),
		() => null,
	);

/** @param {readonly string[]} files @param {string} base @param {Parameters<typeof catalogChange>[2]} parse */
function readCatalogs(files, base, parse) {
	const catalogs = files.filter(isCatalog);
	if (catalogs.length === 0) return [];
	/** @param {string} commit @param {string} path */
	const at = (commit, path) =>
		git("ls-tree", commit, "--", path)
			? git("show", `${commit}:${path}`)
			: null;
	return catalogChange(
		catalogs.map((path) => ({
			path,
			before: at(base, path),
			after: at("HEAD", path),
		})),
		git("ls-files", "-z", "--", "e2e/*.ts")
			.split("\0")
			.filter(Boolean)
			.map((file) => readFileSync(file, "utf8"))
			.join("\n"),
		parse,
	);
}

async function runPick() {
	const green = optionOf("--green");
	const base = green ? standsOn(readGreen(green), "HEAD") : optionOf("--base");
	const list = optionOf("--bundled");
	const bundled = list
		? new Set(readFileSync(list, "utf8").split("\n").filter(Boolean))
		: null;
	const files = base ? changed(base, "HEAD") : [];
	const parse = files.some((file) => ON_THE_PAGE.test(file))
		? await icuParser()
		: null;
	const picked = base
		? pick(files, bundled, readCatalogs(files, base, parse))
		: {
				jobs: [...EVERYTHING],
				why: Object.fromEntries(EVERYTHING.map((job) => [job, "a full run"])),
				askBundler: false,
			};
	tell(base ? `Compared with ${base}:` : "No commit to compare with:");
	for (const job of JOBS)
		tell(
			`- ${job}: ${picked.why[job] ? `because of ${picked.why[job]}` : "not needed"}`,
		);
	// The bundler and the parser can say more, and both need the install.
	const ask =
		picked.askBundler ||
		(!parse && files.some((file) => ON_THE_PAGE.test(file)));
	const out = process.env.GITHUB_OUTPUT;
	if (out)
		appendFileSync(
			out,
			`jobs=${JSON.stringify(picked.jobs)}\nask_packages=${ask}\n`,
		);
}

function runVerdict() {
	const wrong = verdict(
		JSON.parse(process.env.PICKED || "[]"),
		JSON.parse(process.env.NEEDS || "{}"),
	);
	for (const line of wrong) tell(`- ${line}`);
	tell(wrong.length > 0 ? "Not green." : "All that was needed has passed.");
	process.exitCode = wrong.length > 0 ? 1 : 0;
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	const [command] = process.argv.slice(2);
	if (command === "pick") await runPick();
	else if (command === "verdict") runVerdict();
	else throw new Error("usage: pick-jobs.mjs pick|verdict");
}
