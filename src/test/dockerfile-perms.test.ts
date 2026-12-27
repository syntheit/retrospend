// The entrypoint runs as the app's own user (nextjs) while it holds the
// database superuser's credentials. A container restart keeps its writable
// layer, so if the app could rewrite a file the entrypoint runs, code running
// in the app could read the superuser's URL at the next start. Everything the
// entrypoint runs must therefore be root-owned and not writable by nextjs.
// So must everything an operator's script loads: `docker exec` gives it the
// container's own environment, with the superuser's URL.
//
// This reads the Dockerfile; no image is built. The check on a built image is
// scripts/check-entrypoint-perms.sh, run as the image's default user:
//   docker run --rm --entrypoint sh <image> scripts/check-entrypoint-perms.sh
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { scanSources } from "./source-scan";
import { REPO_ROOT } from "./uiRules/paths";

const dockerfile = readFileSync(join(REPO_ROOT, "Dockerfile"), "utf8");
const runner = dockerfile.slice(dockerfile.indexOf("AS runner"));
/** Instructions with continuation lines joined. */
const instructions = runner
	.replace(/\\\n/g, " ")
	.split("\n")
	.map((line) => line.trim())
	.filter((line) => line !== "" && !line.startsWith("#"));

/** What the entrypoint, the scripts it calls or an operator's script read or run, as COPY destinations. */
const ROOT_OWNED = [
	"node_modules",
	"./src",
	"./packages",
	"./generated",
	"prisma/",
	"prisma.config.ts",
	"scripts/",
	"docker-entrypoint.sh",
	"package.json",
];

describe("Dockerfile runner stage", () => {
	it("copies every file the entrypoint and the scripts run without --chown, so it stays root-owned", () => {
		for (const dest of ROOT_OWNED) {
			const copies = instructions.filter(
				(line) => line.startsWith("COPY ") && line.includes(dest),
			);
			expect(copies.length, dest).toBeGreaterThan(0);
			for (const copy of copies) {
				expect(copy, dest).not.toMatch(/--chown/);
			}
		}
	});

	it("fixes ownership and write bits of those paths after the last copy into them", () => {
		const lastCopy = Math.max(
			...instructions.map((line, i) =>
				line.startsWith("COPY ") && ROOT_OWNED.some((d) => line.includes(d))
					? i
					: -1,
			),
		);
		const fix = instructions.findIndex(
			(line, i) =>
				i > lastCopy &&
				line.startsWith("RUN ") &&
				line.includes("chown -h root:root") &&
				line.includes("chmod go-w"),
		);
		expect(fix).toBeGreaterThan(lastCopy);
		const line = instructions[fix] ?? "";
		for (const path of [
			"/app/node_modules",
			"/app/prisma ",
			"/app/scripts",
			"/app/src",
			"/app/packages",
			"/app/generated",
			"/app/prisma.config.ts",
			"/app/docker-entrypoint.sh",
		]) {
			// Once for the owner, once for the write bits.
			expect(line.split(path).length - 1, path).toBe(2);
		}
		// Who can write /app can put another folder in the place of any of these.
		expect(line).toContain("chown root:root /app &&");
		expect(line).toContain("chmod 755 /app &&");
	});

	it("covers every folder of the repository a script imports", () => {
		const imported = new Set(["src", "generated"]);
		for (const file of scanSources({
			roots: ["scripts"],
			include: /\.(ts|mjs)$/,
			exclude: /\.test\./,
		}))
			for (const [, folder] of readFileSync(file, "utf8").matchAll(
				/(?:from|import\()\s*"(?:\.\.\/)+([\w-]+)\//g,
			))
				if (folder && existsSync(join(REPO_ROOT, folder))) imported.add(folder);
		const check = readFileSync(
			join(REPO_ROOT, "scripts/check-entrypoint-perms.sh"),
			"utf8",
		);
		const checked = check.match(/^paths="(.*)"$/m)?.[1]?.split(" ") ?? [];
		expect(imported.size).toBeGreaterThan(2);
		for (const folder of imported) {
			expect(checked, folder).toContain(folder);
			expect(
				ROOT_OWNED.some((d) => d.replace(/^\.\/|\/$/g, "") === folder),
				folder,
			).toBe(true);
		}
	});

	it("turns off the compile caches in /tmp, and the check in the image asks for the same ones", () => {
		const off = [
			["NODE_DISABLE_COMPILE_CACHE", "1"],
			["TSX_DISABLE_CACHE", "1"],
			["JITI_FS_CACHE", "false"],
		] as const;
		const check = readFileSync(
			join(REPO_ROOT, "scripts/check-entrypoint-perms.sh"),
			"utf8",
		);
		for (const [name, value] of off) {
			expect(instructions).toContain(`ENV ${name}=${value}`);
			expect(check).toContain(`"\${${name}:-}" = "${value}"`);
		}
	});

	it("switches to nextjs only after that, and never hands those paths back", () => {
		const user = instructions.indexOf("USER nextjs");
		const fix = instructions.findIndex((line) =>
			line.includes("chown -h root:root"),
		);
		expect(fix).toBeGreaterThan(-1);
		expect(user).toBeGreaterThan(fix);
		const handedBack = instructions.filter(
			(line) =>
				/chown\b.*\bnextjs/.test(line) &&
				ROOT_OWNED.some((d) => line.includes(d)),
		);
		expect(handedBack).toEqual([]);
	});

	it("keeps only the app's own build writable by nextjs", () => {
		const chowned = instructions
			.filter((line) => line.startsWith("COPY ") && line.includes("--chown"))
			.map((line) => line.split(/\s+/).at(-1));
		expect(chowned.sort()).toEqual(["./", "./.next/static"].sort());
	});

	// A new named volume takes the owner of the folder it covers; without one
	// it belongs to root, and every upload or export fails.
	it("makes the folder of each data volume in the sample compose files for the app's user", () => {
		const own = instructions.find((line) => line.includes("mkdir -p /data/"));
		for (const file of ["docker-compose.yml", "docker-compose.example.yml"]) {
			const compose = readFileSync(join(REPO_ROOT, file), "utf8");
			const folders = [...compose.matchAll(/^\s*- \w+:(\/data\/\w+)$/gm)].map(
				(m) => m[1] as string,
			);
			expect(folders.sort(), file).toEqual(["/data/exports", "/data/uploads"]);
			for (const folder of folders)
				expect(own?.split("chown nextjs:nodejs")[1], folder).toContain(folder);
		}
	});
});
