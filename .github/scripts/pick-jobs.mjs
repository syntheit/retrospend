#!/usr/bin/env node
// Which jobs a change needs. The one place that says so: ci.yml asks it before
// anything runs and again at the end, where a job it asked for must have
// passed. No dependencies, so it runs before the install.
//
//   node .github/scripts/pick-jobs.mjs pick [--base <commit> | --green <file>] [--bundled <file>]
//   node .github/scripts/pick-jobs.mjs verdict      PICKED and NEEDS from the workflow
//
// --green is a list of commits that passed, newest first: the change is all
// that came after the first one this commit stands on, so what a red or a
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

/** Text only a person reads, or a translator: no program takes a decision from it. */
const WORDS =
	/^(docs\/|packages\/i18n\/messages\/|\.github\/ISSUE_TEMPLATE\/|LICENSE$)|\.md$/;

/**
 * Words in a path that put it near the encryption, the keys, the vault, sync,
 * migrations or signing in. A name too many costs minutes; one too few would
 * let a change there skip a suite.
 */
const NEAR =
	/^((en|de)?crypt.*|cipher.*|(un)?seal.*|protect.*|vaults?|keys?|keyed|key(ring|store|holder)|sodium|libsodium|epochs?|blind|sync.*|resync|device|engine|auth(n|z|enticat.*|oriz.*)?|passwords?|passkeys?|credentials?|secrets?|sessions?|tokens?|factor|recover.*|rotate|rotation|turned|k9|migrat.*|rls|grants?|privileges?|owner|access|scopes?|backup|restore|erase|wipe|leave|db|login|unlock|admin|guest|claim|invite.*|trpc|security|csp|principal)$/;
const NEAR_PAIRS = /^src\/proxy\.ts$|sign-?(in|up|out)|turn-?o(n|ff)|lost-?record/i;

/** @param {string} path */
export function nearEncryption(path) {
	const words = path
		.replace(/([a-z0-9])([A-Z])/g, "$1-$2")
		.toLowerCase()
		.split(/[^a-z0-9]+/);
	return NEAR_PAIRS.test(path) || words.some((word) => NEAR.test(word));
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
	// A Go test runs the restore steps of this page.
	{
		name: "restore steps",
		fits: (p) => p === "docs/self-hosting.md",
		jobs: ["words", "sidecar"],
	},
	{ name: "words", fits: (p) => WORDS.test(p), jobs: ["words"] },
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
		fits: (p) => /^(src|public)\//.test(p),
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
 * @returns {{ jobs: Job[]; why: Record<string, string>; askBundler: boolean }}
 */
export function pick(files, bundled = null) {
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

function runPick() {
	const green = optionOf("--green");
	const base = green
		? standsOn(readFileSync(green, "utf8").split("\n").filter(Boolean), "HEAD")
		: optionOf("--base");
	const list = optionOf("--bundled");
	const bundled = list
		? new Set(readFileSync(list, "utf8").split("\n").filter(Boolean))
		: null;
	const picked = base
		? pick(changed(base, "HEAD"), bundled)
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
	const out = process.env.GITHUB_OUTPUT;
	if (out)
		appendFileSync(
			out,
			`jobs=${JSON.stringify(picked.jobs)}\nask_bundler=${picked.askBundler}\n`,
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
	if (command === "pick") runPick();
	else if (command === "verdict") runVerdict();
	else throw new Error("usage: pick-jobs.mjs pick|verdict");
}
