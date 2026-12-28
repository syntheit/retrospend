import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
	EVERYTHING,
	JOBS,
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
			jobs(
				"docs/ui/GUIDELINE.md",
				"README.md",
				"apps/mobile/README.md",
				"packages/i18n/messages/es/budget.json",
			),
		).toEqual(["words"]);
	});

	it("the restore steps runs the test that carries them out", () => {
		expect(jobs("docs/self-hosting.md")).toEqual(["words", "sidecar"]);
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
	const choose = (dir: string, args: string[]) => {
		const out = join(dir, ".git", "out");
		writeFileSync(out, "");
		execFileSync("node", [script, "pick", ...args], {
			cwd: dir,
			stdio: "pipe",
			env: { ...process.env, GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: "" },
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
		try {
			// The commit in between was never green: its files count too.
			writeFileSync(green, `${"0".repeat(40)}\n${first}\n`);
			expect(choose(dir, ["--green", green])).toEqual([
				"check",
				"docker",
				"sidecar",
			]);
			writeFileSync(green, `${second}\n${first}\n`);
			expect(choose(dir, ["--green", green])).toEqual(["words"]);
			writeFileSync(green, `${"0".repeat(40)}\n`);
			expect(choose(dir, ["--green", green])).toEqual(EVERYTHING);
			writeFileSync(green, "");
			expect(choose(dir, ["--green", green])).toEqual(EVERYTHING);
			expect(choose(dir, [])).toEqual(EVERYTHING);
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
