import { execFileSync } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "@formatjs/icu-messageformat-parser";
import { describe, expect, it, vi } from "vitest";
import {
	catalogChange,
	EVERYTHING,
	greenCommits,
	JOBS,
	NEAR,
	NEAR_NAMES,
	nearEncryption,
	pick,
	ruleOf,
	standsOn,
	verdict,
} from "../../../.github/scripts/pick-jobs.mjs";

// Git writes whole repositories here: seconds on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

const root = join(import.meta.dirname, "../../..");
const script = join(root, ".github/scripts/pick-jobs.mjs");
const tracked = execFileSync("git", ["ls-files", "-z"], {
	cwd: root,
	encoding: "utf8",
	maxBuffer: 1 << 26,
})
	.split("\0")
	.filter(Boolean);
const nothing: ReadonlySet<string> = new Set();
const read = (file: string) => readFileSync(join(root, file), "utf8");
/** The texts of a catalog under their keys. */
function textsAt(path: string): Record<string, string> {
	const walk = (tree: object, prefix: string): [string, string][] =>
		Object.entries(tree).flatMap(([key, value]) =>
			typeof value === "string"
				? [[prefix + key, value] as [string, string]]
				: walk(value, `${prefix}${key}.`),
		);
	return Object.fromEntries(
		walk(JSON.parse(read(`packages/i18n/messages/${path}`)), ""),
	);
}

describe("a file of this repository", () => {
	it("has a rule, so that a new folder at the top is noticed", () => {
		expect(tracked.filter((file) => !ruleOf(file))).toEqual([]);
	});

	it("brings at least one job", () => {
		expect(
			tracked.filter((file) => pick([file], nothing).jobs.length === 0),
		).toEqual([]);
	});

	it("runs everything when no rule names it", () => {
		expect(pick(["brand-new/thing.ts"], nothing).jobs).toEqual(EVERYTHING);
		expect(pick(["docs/a.md", "brand-new/thing.ts"], nothing).jobs).toEqual(
			EVERYTHING,
		);
	});
});

describe("a change near the encryption", () => {
	// Written from the map of the review of 2026-12-27, not from the rule.
	const PLACES = [
		"packages/crypto/",
		"packages/device-account/",
		"packages/device-db/",
		"packages/device-server/",
		"packages/device-sync/",
		"packages/engine/",
		"packages/api-contract/src/protection/",
		"packages/api-contract/src/sync/",
		"packages/api-contract/src/vault/",
		"src/server/crypto/",
		"src/server/better-auth/",
		"src/server/services/auth/",
		"src/server/services/keys/",
		"src/server/services/protection/",
		"src/server/services/protection-keys/",
		"src/server/services/sync/",
		"src/server/services/vault/",
		"src/server/api/protection/",
		"src/server/api/v1/protection/",
		"src/server/api/v1/sync/",
		"src/server/api/v1/vault/",
		"src/lib/protection/",
		"src/lib/device-engine/",
		"src/features/protection/",
		"src/features/recovery/",
		"src/features/settings/protection/",
		"src/features/settings/security/",
		"src/app/api/auth/",
		"src/app/(site)/auth/",
		"src/app/(site)/login/",
		"src/app/(site)/signup/",
		"src/test/device-db/",
		"src/test/device-server/",
		"src/test/device-sync/",
		"src/test/migrations/",
		"apps/mobile/src/auth/",
		"apps/mobile/src/protection/",
		"apps/mobile/src/features/recovery/",
		"apps/mobile/src/features/settings/protection/",
		"prisma/bootstrap/",
		"prisma/grants/",
		"prisma/migrations/",
		"prisma/rollback/",
	];
	it.each(PLACES)("runs everything: %s", (place) => {
		const files = tracked.filter(
			(file) => file.startsWith(place) && !file.endsWith(".md"),
		);
		expect(files).not.toEqual([]);
		for (const file of files)
			expect([file, pick([file], nothing).jobs]).toEqual([file, EVERYTHING]);
	});

	it("runs everything for all code that uses the encryption itself", () => {
		const uses = tracked.filter(
			(file) =>
				/\.(ts|tsx|mjs|js)$/.test(file) &&
				!/(^|\/)(test|__tests__)\/|\.test\.tsx?$/.test(file) &&
				/["'](@retrospend\/crypto|react-native-libsodium|libsodium[^"']*)/.test(
					read(file),
				),
		);
		expect(uses.length).toBeGreaterThan(30);
		expect(
			uses.filter(
				(file) => pick([file], nothing).jobs.length < EVERYTHING.length,
			),
		).toEqual([]);
	});

	// For each word of the rule a file that nothing else in it catches.
	const CAUGHT_BY: [string, string][] = [
		["(en|de)?crypt.*", "apps/mobile/src/crypto/native.ts"],
		["cipher.*", "apps/mobile/test/cipherFake.ts"],
		["(un)?seal.*", "e2e/sealing-seed.ts"],
		["protect.*", "e2e/fixtures/protected-user.ts"],
		["vaults?", "src/server/api/v1/vault/index.ts"],
		["keys?", "src/lib/category-name-key.ts"],
		["keyed", "src/server/api/keyed-write.ts"],
		["sync.*", "apps/mobile/src/data/sync.ts"],
		["device", "src/app/device/page.tsx"],
		["engine", "src/test/engine-store.ts"],
		["auth(n|z|enticat.*|oriz.*)?", "e2e/auth.spec.ts"],
		["passwords?", "apps/mobile/app/forgot-password.tsx"],
		["credentials?", "e2e/fixtures/credentials.ts"],
		["secrets?", "src/lib/redact-secrets.ts"],
		["sessions?", "src/hooks/use-session.ts"],
		["tokens?", "src/styles/tokens.css"],
		["factor", "apps/mobile/test/twoFactorCodeLength.ts"],
		["recover.*", "src/features/recovery/reset-flow.tsx"],
		["turned", "apps/mobile/test/home-turned.test.tsx"],
		["k9", "src/test/k9-core-paths.test.ts"],
		["migrat.*", "src/lib/schemas/envelope-migration.ts"],
		["rls", "src/server/__tests__/rls.pg.test.ts"],
		["privileges?", "src/server/__tests__/least-privilege.pg.test.ts"],
		["owner", "sidecar/config/owner.go"],
		["access", "src/app/dev/components/access.ts"],
		["scopes?", "src/server/api/v1/scopes.ts"],
		["backup", "sidecar/tasks/backup.go"],
		["restore", "src/server/services/payments/confirm-restore.ts"],
		["wipe", "apps/mobile/src/data/wipe-paths.test.ts"],
		["db", "e2e/db-guard.ts"],
		["login", "src/app/(site)/login/page.tsx"],
		["unlock", "apps/mobile/app/unlock.tsx"],
		["admin", "e2e/flows/admin.spec.ts"],
		["guest", "e2e/flows/guest-project.spec.ts"],
		["claim", "src/server/api/routers/claim.ts"],
		["invite.*", "src/server/api/routers/invite.ts"],
		["trpc", "src/trpc/links.ts"],
		["security", "src/lib/security-txt.ts"],
		["csp", "src/lib/csp.ts"],
		["principal", "src/server/services/api-v1/principal.service.ts"],
		[String(/^src\/proxy\.ts$/), "src/proxy.ts"],
		[String(/sign-?(in|up|out)/i), "e2e/flows/sign-up.spec.ts"],
		[String(/turn-?o(n|ff)/i), "src/test/attack/race-turn-on.pg.test.ts"],
	];
	it.each(CAUGHT_BY)("knows the word %s by %s", (_word, file) => {
		expect(tracked).toContain(file);
		expect(pick([file], nothing).jobs).toEqual(EVERYTHING);
	});
	it("has no word without a file of its own", () => {
		expect([...NEAR, ...NEAR_NAMES.map(String)].sort()).toEqual(
			CAUGHT_BY.map(([word]) => word).sort(),
		);
	});

	it("reads names however they are written", () => {
		for (const path of [
			"src/a/useVault.ts",
			"src/a/vault.ts",
			"src/a/data-key.service.ts",
			"src/a/TurnOnSheet.tsx",
			"src/a/signIn.ts",
			"src/(site)/sign-up/page.tsx",
		])
			expect([path, nearEncryption(path)]).toEqual([path, true]);
		for (const path of ["src/a/keyboard.ts", "src/a/monkeys/author.ts"])
			expect([path, nearEncryption(path)]).toEqual([path, false]);
	});
});

describe("a change of", () => {
	const jobs = (...files: string[]) => pick(files, nothing).jobs;
	const web = [
		"check",
		"pg",
		"pg-sealed",
		"build",
		"docker",
		"e2e",
		"e2e-sealed",
		"visual",
	];

	it("words or docs runs the two minutes", () => {
		expect(
			jobs("docs/ui/GUIDELINE.md", "README.md", "apps/mobile/README.md"),
		).toEqual(["words"]);
	});

	it("a page that a database test follows runs that test", () => {
		const sidecar = read(".github/workflows/ci.yml")
			.split(/^ {2}sidecar:$/m)[1]
			?.split(/^ {2}[a-z][\w-]*:$/m)[0];
		const missed = tracked
			.filter((file) => /(\.pg\.test\.ts|_test\.go)$/.test(file))
			.flatMap((file) =>
				[...read(file).matchAll(/["'`](?:[^"'`\n]*\/)?([\w.-]+\.md)["'`]/g)]
					.flatMap(([, name]) =>
						tracked.filter((page) => page.endsWith(`/${name}`)),
					)
					.filter((page) => {
						const run = jobs(page);
						const there =
							file.startsWith("sidecar/") || sidecar?.includes(file);
						return !run.includes("pg") && !(there && run.includes("sidecar"));
					})
					.map((page) => `${page} for ${file}`),
			);
		expect(missed).toEqual([]);
		expect(jobs("docs/self-hosting.md")).toEqual(["words", "sidecar"]);
	});

	it("a file the phone's tests read runs them", () => {
		const outside = tracked
			.filter((file) => /^apps\/mobile\/.*\.test\.tsx?$/.test(file))
			.flatMap((file) =>
				[
					...read(file)
						.replace(/",\s*"/g, "/")
						.matchAll(/["/]((?:src|public)\/[\w./-]+)"/g),
				].map((match) => match[1] as string),
			)
			.filter(
				(path) =>
					path.startsWith("public/") ||
					(tracked.includes(path) && !tracked.includes(`apps/mobile/${path}`)),
			);
		expect(outside).toContain("src/lib/version.ts");
		expect(outside).toContain("public/images/flags");
		expect(outside.filter((path) => !jobs(path).includes("mobile"))).toEqual(
			[],
		);
	});

	it("words beside code runs them once, in check", () => {
		expect(jobs("docs/releasing.md", "biome.jsonc")).toEqual(["check"]);
	});

	it("the phone app builds it", () => {
		expect(jobs("apps/mobile/src/ui/Button.tsx")).toEqual([
			"check",
			"mobile",
			"phones",
		]);
	});

	it("a phone test does not build the app", () => {
		expect(jobs("apps/mobile/src/ui/Button.test.tsx")).toEqual([
			"check",
			"mobile",
		]);
	});

	it("the sidecar leaves the web alone", () => {
		expect(jobs("sidecar/tasks/rates.go")).toEqual([
			"check",
			"docker",
			"sidecar",
		]);
	});

	it("the web leaves the phones alone", () => {
		expect(jobs("src/components/ui/button.tsx")).toEqual(web);
		expect(jobs("src/server/services/search.service.ts")).toEqual(web);
	});

	it("the workflows, the packages or the lockfile runs everything", () => {
		for (const file of [
			".github/workflows/ci.yml",
			".github/scripts/pick-jobs.mjs",
			"packages/domain/src/money.ts",
			"packages/i18n/src/load.ts",
			"pnpm-lock.yaml",
			"Dockerfile",
		])
			expect([file, jobs(file)]).toEqual([file, EVERYTHING]);
	});
});

describe("server code that is built into the phone app", () => {
	const file = "src/server/services/search.service.ts";

	it("builds the phones when the bundler names it", () => {
		const { jobs, askBundler } = pick([file], new Set([file]));
		expect(jobs).toEqual(EVERYTHING.filter((job) => job !== "sidecar"));
		expect(askBundler).toBe(false);
	});

	it("builds them as long as nobody asked the bundler", () => {
		const { jobs, askBundler } = pick([file]);
		expect(jobs).toContain("phones");
		expect(jobs).toContain("mobile");
		expect(askBundler).toBe(true);
	});

	it("does not ask when the answer changes nothing", () => {
		expect(pick([file, "pnpm-lock.yaml"]).askBundler).toBe(false);
		expect(pick(["docs/a.md"]).askBundler).toBe(false);
	});
});

describe("a change of message catalogs", () => {
	const at = (path: string) => `packages/i18n/messages/${path}`;
	const browserTests = tracked
		.filter((file) => /^e2e\/.*\.ts$/.test(file))
		.map(read)
		.join("\n");
	/** One text of a real catalog, by its key, changed. */
	const change = (
		path: string,
		key: string,
		text: string,
		parser: Parameters<typeof catalogChange>[2] = (message) =>
			parse(message) as ReturnType<NonNullable<typeof parser>>,
	) => {
		const before = read(at(path));
		const tree = JSON.parse(before);
		const parts = key.split(".");
		const last = parts.pop() as string;
		const group = parts.reduce((node, part) => node[part], tree);
		expect(typeof group[last]).toBe("string");
		group[last] = text;
		return catalogChange(
			[{ path: at(path), before, after: JSON.stringify(tree) }],
			browserTests,
			parser,
		);
	};
	const local = ["check", "mobile"];
	const browser = ["e2e", "e2e-sealed"];

	it.each(["de", "es", "fr", "pt-BR", "ru"])(
		"runs the words alone for texts in %s",
		(locale) => {
			expect(
				change(`${locale}/mobile.json`, "common.storeError", "Otro"),
			).toEqual([]);
			expect(pick([at(`${locale}/mobile.json`)], nothing, []).jobs).toEqual([
				"words",
			]);
		},
	);

	it("runs check and the phone's tests for an English text, which they hold", () => {
		const { common } = JSON.parse(read(at("en/mobile.json")));
		expect(read("apps/mobile/src/auth/StoreNotOpen.test.tsx")).toContain(
			common.storeError,
		);
		const jobs = change("en/mobile.json", "common.storeError", "Other words");
		expect(jobs).toEqual(expect.arrayContaining(local));
		expect(pick([at("en/mobile.json")], nothing, jobs).jobs).toEqual(
			expect.arrayContaining(local),
		);
	});

	// The tests found when every text but the English ones was changed.
	it.each([
		["de", "push", "src/server/services/push/message.test.ts", "Deine"],
		["fr", "push", "src/server/services/push/message.test.ts", "Ton"],
		[
			"es",
			"notificationText",
			"src/server/api/v1/notifications/__tests__/notice-read-time.pg.test.ts",
			"Alguien cerró un período en un proyecto en el que participas",
		],
	])("runs them for %s/%s.json, which %s holds", (locale, name, file, text) => {
		expect(read(file)).toContain(text);
		const [key = ""] = Object.keys(textsAt(`${locale}/${name}.json`));
		expect(change(`${locale}/${name}.json`, key, "Otro")).toEqual([
			"check",
			"pg",
			"pg-sealed",
		]);
	});

	it("runs check and the phone's tests for Argentine Spanish, which they hold", () => {
		expect(read("apps/mobile/src/lib/i18n.test.ts")).toContain('"Inicio"');
		expect(change("es-AR/mobile.json", "tabs.home", "Otro")).toEqual(
			expect.arrayContaining(local),
		);
	});

	it("runs the Postgres suite for the texts the server sends, in any language", () => {
		const sent = tracked
			.filter(
				(file) =>
					/^src\/server\/.*\.ts$/.test(file) && !file.endsWith(".test.ts"),
			)
			.flatMap((file) => [
				...read(file).matchAll(/serverTranslator\(\w+, "(\w+)"\)/g),
			])
			.map(([, name]) => name);
		expect(sent.length).toBeGreaterThan(1);
		for (const name of sent)
			expect(
				catalogChange(
					[
						{
							path: at(`ru/${name}.json`),
							before: '{"a":"A"}',
							after: '{"a":"B"}',
						},
					],
					"",
					null,
				),
			).toEqual(["check", "pg", "pg-sealed"]);
	});

	it.each([
		["taken out", { a: "A", b: "B" }, { a: "A" }],
		["added", { a: "A" }, { a: "A", b: "B" }],
		["renamed", { a: "A" }, { b: "A" }],
		["moved into a group", { a: "A" }, { a: { a: "A" } }],
		["in a new file", null, { a: "A" }],
		["in a file that went", { a: "A" }, null],
	])("runs them in every language for a key %s", (_, before, after) => {
		const text = (tree: object | null) => tree && JSON.stringify(tree);
		expect(
			catalogChange(
				[{ path: at("ru/a.json"), before: text(before), after: text(after) }],
				browserTests,
				null,
			),
		).toEqual(local);
	});

	it("runs the browser tests for a text they look for inside a plural", () => {
		const text =
			"Move {count, plural, one {# expense} other {# expenses}} to {name}";
		expect(Object.values(textsAt("en/activity.json"))).toContain(text);
		expect(read("e2e/flows/bulk-categorize.spec.ts")).toContain(
			"Move 2 expenses to",
		);
		const moved = (page: string) =>
			catalogChange(
				[
					{
						path: at("en/activity.json"),
						before: JSON.stringify({ a: text }),
						after: JSON.stringify({ a: "{count} {name}" }),
					},
				],
				page,
				(message) => parse(message) as never,
			);
		expect(moved(browserTests)).toEqual([...local, ...browser]);
		// Each branch by itself, and never the words of the syntax.
		expect(moved("getByText(/2 expenses/)")).toEqual([...local, ...browser]);
		expect(moved("the plural of count and other names")).toEqual(local);
	});

	it("runs them for a text of the person who uses Argentine Spanish", () => {
		expect(read("e2e/flows/corrections.spec.ts")).toContain(
			JSON.parse(read(at("es-AR/corrections.json"))).read.cancel,
		);
		expect(
			change("es-AR/corrections.json", "read.cancel", "Otra cosa"),
		).toEqual([...local, ...browser]);
	});

	it("leaves them out for a text they do not hold", () => {
		const gone = (parser: Parameters<typeof catalogChange>[2]) =>
			catalogChange(
				[{ path: at("en/a.json"), before: '{"a":"Qwxz"}', after: '{"a":"B"}' }],
				browserTests,
				parser,
			);
		expect(gone((message) => parse(message) as never)).toEqual(local);
		// Nobody could read the pieces: then they might.
		expect(gone(null)).toEqual([...local, ...browser]);
	});

	it("runs all it could need when nobody read the catalogs", () => {
		expect(pick([at("es/a.json")], nothing).jobs).toEqual([
			"check",
			"pg",
			"pg-sealed",
			...local.slice(1),
			...browser,
		]);
	});
});

describe("a green commit", () => {
	const here = "syntheit/retrospend";
	const run = (over: object = {}) => ({
		event: "push",
		status: "completed",
		conclusion: "success",
		head_sha: "good",
		head_repository: { full_name: here },
		...over,
	});
	const green = (over: object) =>
		greenCommits({ workflow_runs: [run(over)] }, here);

	it.each(["push", "schedule", "workflow_dispatch"])(
		"comes from a %s in this repository",
		(event) => {
			expect(green({ event })).toEqual(["good"]);
		},
	);

	it.each([
		["a pull request", { event: "pull_request" }],
		["a pull request on its own terms", { event: "pull_request_target" }],
		["an event nobody thought of", { event: "workflow_run" }],
		["no event", { event: undefined }],
		["a fork", { head_repository: { full_name: "someone/retrospend" } }],
		["a fork that is gone", { head_repository: null }],
		["a red run", { conclusion: "failure" }],
		["a cancelled run", { conclusion: "cancelled" }],
		["a run that is not over", { status: "in_progress", conclusion: null }],
	])("never comes from %s", (_, over) => {
		expect(green(over)).toEqual([]);
	});

	it("is none in an answer that holds no runs", () => {
		expect(greenCommits({}, here)).toEqual([]);
	});
});

describe("the last job", () => {
	const needs = (over: Record<string, string>) =>
		Object.fromEntries(
			Object.entries({
				pick: "success",
				...Object.fromEntries(
					JOBS.map((job) => [job, job === "words" ? "success" : "skipped"]),
				),
				...over,
			}).map(([job, result]) => [job, { result }]),
		);

	it("passes when what was picked passed and the rest was skipped", () => {
		expect(verdict(["words"], needs({}))).toEqual([]);
	});

	it.each(["skipped", "cancelled", "failure"])(
		"fails on a picked job that is %s",
		(result) => {
			expect(verdict(["words"], needs({ words: result }))).toEqual([
				`words: ${result}, not success`,
			]);
		},
	);

	it("fails on a job that is not among its needs, picked or not", () => {
		const { words: _, visual: __, ...rest } = needs({});
		expect(verdict(["words"], rest)).toEqual([
			"words: missing, not success",
			"visual: missing, not skipped",
		]);
	});

	it("fails when the choice itself did not pass", () => {
		expect(verdict([], needs({ pick: "failure", words: "skipped" }))).toEqual([
			"pick: failure",
		]);
		expect(verdict([], needs({ pick: "cancelled" }))).not.toEqual([]);
	});

	it("fails on a job nobody knows", () => {
		expect(verdict(["words", "wrods"], needs({}))).toEqual([
			"wrods: no such job",
		]);
	});

	it("says so with its exit code, and fails with nothing to read", () => {
		const run = (env: Record<string, string>) => {
			try {
				execFileSync("node", [script, "verdict"], {
					env: { ...process.env, PICKED: "", NEEDS: "", ...env },
					stdio: "pipe",
				});
				return 0;
			} catch (error) {
				return (error as { status: number }).status;
			}
		};
		const NEEDS = JSON.stringify(needs({}));
		expect(run({ PICKED: '["words"]', NEEDS })).toBe(0);
		expect(run({ PICKED: '["check"]', NEEDS })).toBe(1);
		expect(run({})).toBe(1);
	});
});

describe("the choice on a real history", () => {
	/** A repository with one commit per list of files; gives its hashes. */
	function history(
		steps: ((
			write: (f: string) => void,
			git: (...a: string[]) => string,
		) => void)[],
	) {
		const dir = mkdtempSync(join(tmpdir(), "pick-jobs-"));
		const git = (...args: string[]) =>
			execFileSync(
				"git",
				["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
				{ cwd: dir, encoding: "utf8" },
			).trim();
		git("init", "-q", "-b", "main");
		const commits = steps.map((step, at) => {
			step((file) => {
				execFileSync("mkdir", ["-p", join(dir, file, "..")]);
				writeFileSync(join(dir, file), `${file} ${"x".repeat(200)}\n`);
			}, git);
			git("add", "-A");
			git("commit", "-q", "--allow-empty", "-m", `step ${at}`);
			return git("rev-parse", "HEAD");
		});
		return { dir, commits };
	}
	const asked = (dir: string) =>
		/^ask_packages=(.*)$/m.exec(
			readFileSync(join(dir, ".git", "out"), "utf8"),
		)?.[1];
	const choose = (dir: string, args: string[], by = script) => {
		const out = join(dir, ".git", "out");
		writeFileSync(out, "");
		execFileSync("node", [by, "pick", ...args], {
			cwd: dir,
			stdio: "pipe",
			env: {
				...process.env,
				GITHUB_OUTPUT: out,
				GITHUB_STEP_SUMMARY: "",
				GITHUB_REPOSITORY: "o/r",
			},
		});
		const jobs = /^jobs=(.*)$/m.exec(readFileSync(out, "utf8"))?.[1] ?? "";
		return JSON.parse(jobs) as string[];
	};

	it("sees the old place of a file that moved", () => {
		const { dir, commits } = history([
			(write) => write("src/server/crypto/open.ts"),
			(_, git) => {
				execFileSync("mkdir", [
					"-p",
					join(git("rev-parse", "--show-toplevel"), "docs"),
				]);
				git("mv", "src/server/crypto/open.ts", "docs/open.md");
			},
		]);
		try {
			expect(choose(dir, ["--base", commits[0] as string])).toEqual(EVERYTHING);
		} finally {
			rmSync(dir, { recursive: true });
		}
	});

	it("compares with the newest green commit it stands on, and with none runs everything", () => {
		const { dir, commits } = history([
			(write) => write("src/a.ts"),
			(write) => write("sidecar/a.go"),
			(write) => write("docs/a.md"),
		]);
		const [first, second] = commits as [string, string];
		const green = join(dir, ".git", "green");
		const runs = (event: string, ...shas: string[]) =>
			writeFileSync(
				green,
				JSON.stringify({
					workflow_runs: shas.map((head_sha) => ({
						event,
						head_sha,
						status: "completed",
						conclusion: "success",
						head_repository: { full_name: "o/r" },
					})),
				}),
			);
		try {
			// The commit in between was never green: its files count too.
			runs("push", "0".repeat(40), first);
			expect(choose(dir, ["--green", green])).toEqual([
				"check",
				"docker",
				"sidecar",
			]);
			runs("push", second, first);
			expect(choose(dir, ["--green", green])).toEqual(["words"]);
			runs("pull_request", second, first);
			expect(choose(dir, ["--green", green])).toEqual(EVERYTHING);
			runs("push", "0".repeat(40));
			expect(choose(dir, ["--green", green])).toEqual(EVERYTHING);
			writeFileSync(green, "");
			expect(choose(dir, ["--green", green])).toEqual(EVERYTHING);
			expect(choose(dir, [])).toEqual(EVERYTHING);
		} finally {
			rmSync(dir, { recursive: true });
		}
	});

	it("reads what a commit changed in the catalogs", () => {
		const en = "packages/i18n/messages/en/a.json";
		const { dir, commits } = history([
			(_, git) => {
				const top = git("rev-parse", "--show-toplevel");
				execFileSync("mkdir", [
					"-p",
					join(top, en, ".."),
					join(top, "e2e/flows"),
				]);
				writeFileSync(join(top, en), '{"a":"Save it","b":"Other"}');
				writeFileSync(join(top, "e2e/flows/a.spec.ts"), 'name: "Save it"');
			},
			(_, git) =>
				writeFileSync(
					join(git("rev-parse", "--show-toplevel"), en),
					'{"a":"Save it","b":"Another"}',
				),
			(_, git) =>
				writeFileSync(
					join(git("rev-parse", "--show-toplevel"), en),
					'{"a":"Keep it","b":"Another"}',
				),
			(_, git) =>
				writeFileSync(
					join(git("rev-parse", "--show-toplevel"), en),
					'{"a":"Keep it"}',
				),
		]);
		try {
			const git = (...args: string[]) =>
				execFileSync("git", args, { cwd: dir, stdio: "pipe" });
			const from = (at: number) => {
				git("checkout", "-q", commits[at + 1] as string);
				return choose(dir, ["--base", commits[at] as string]);
			};
			expect(from(0)).toEqual(["check", "mobile"]);
			expect(from(1)).toEqual(["check", "mobile", "e2e", "e2e-sealed"]);
			expect(from(2)).toEqual(["check", "mobile"]);
			// As on GitHub before the install: more jobs, and it asks for the packages.
			const alone = join(dir, ".git", "pick-jobs.mjs");
			copyFileSync(script, alone);
			git("checkout", "-q", commits[1] as string);
			const first = ["--base", commits[0] as string];
			expect(choose(dir, first, alone)).toEqual([
				"check",
				"mobile",
				"e2e",
				"e2e-sealed",
			]);
			expect(asked(dir)).toBe("true");
			choose(dir, first);
			expect(asked(dir)).toBe("false");
		} finally {
			rmSync(dir, { recursive: true });
		}
	});

	it("knows no commit that is not there", () => {
		expect(standsOn(["f".repeat(40)], "HEAD")).toBeUndefined();
	});
});

describe("pnpm test:words", () => {
	it("runs every unit test that reads the catalogs or the docs", () => {
		const { scripts } = JSON.parse(read("package.json")) as {
			scripts: Record<string, string>;
		};
		const [, , ...filters] = (scripts["test:words"] ?? "").split(" ");
		expect(read(".github/workflows/ci.yml")).toContain(
			"run: pnpm --filter @retrospend/mobile test src/lib/catalog-keys.test.ts\n",
		);
		expect(filters.length).toBeGreaterThan(5);
		const readers = tracked.filter(
			(file) =>
				/^(src|packages)\/.*\.test\.ts$/.test(file) &&
				!file.endsWith(".pg.test.ts") &&
				/@retrospend\/i18n|i18n\/messages|["']docs["'/]/.test(read(file)),
		);
		expect(readers.length).toBeGreaterThan(15);
		expect(
			readers.filter((file) => !filters.some((part) => file.includes(part))),
		).toEqual([]);
	});
});

describe("ci.yml", () => {
	const ci = read(".github/workflows/ci.yml");
	/** Each job's own lines, by its name. */
	const blocks = new Map(
		(ci.split(/^jobs:\n/m)[1] ?? "")
			.split(/^(?= {2}[a-z][\w-]*:$)/m)
			.map((block) => [/^ {2}([\w-]+):/.exec(block)?.[1] ?? "", block]),
	);

	it("has every job of the list, each run only when it was picked", () => {
		for (const job of JOBS)
			expect([job, blocks.get(job)]).toEqual([
				job,
				expect.stringContaining(
					`    needs: pick\n    if: contains(fromJSON(needs.pick.outputs.jobs), '${job}')\n`,
				),
			]);
	});

	it("has no job the last one does not wait for", () => {
		const names = [...blocks.keys()].filter((name) => name && name !== "ci");
		expect(names.sort()).toEqual(["pick", ...JOBS].sort());
		const listed = /needs:\s*\[([^\]]+)\]/.exec(blocks.get("ci") ?? "")?.[1];
		expect(
			listed
				?.split(",")
				.map((name) => name.trim())
				.filter(Boolean)
				.sort(),
		).toEqual(["pick", ...JOBS].sort());
		expect(blocks.get("ci")).toContain("    if: always()\n");
	});

	it("starts without a filter on paths, which would leave the last job out", () => {
		expect(ci).not.toMatch(/^\s+paths(-ignore)?:/m);
	});

	it("names only scripts that are there", () => {
		for (const [, file = ""] of ci.matchAll(/(\.github\/scripts\/[\w.-]+)/g))
			expect([file, existsSync(join(root, file))]).toEqual([file, true]);
	});
});
