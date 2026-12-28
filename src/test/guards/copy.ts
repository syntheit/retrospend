// The throwaway copy the guards are taken out in. The sources are copied; the
// packages are not: each node_modules is made again with the same links, so a
// workspace package leads into the copy and everything else to the one store.
import { execFileSync } from "node:child_process";
import {
	constants,
	copyFileSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readlinkSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** Made by a build and not committed, and tests need them. */
const BUILT = ["generated", "packages/device-server/dist"];

function relink(from: string, to: string): void {
	mkdirSync(to, { recursive: true });
	for (const entry of readdirSync(from, { withFileTypes: true })) {
		const [source, target] = [join(from, entry.name), join(to, entry.name)];
		if (entry.isSymbolicLink()) symlinkSync(readlinkSync(source), target);
		else if (entry.name === ".pnpm") symlinkSync(source, target);
		else if (entry.isDirectory() && entry.name.startsWith("@"))
			relink(source, target);
		else if (entry.name === ".bin")
			cpSync(source, target, { recursive: true, verbatimSymlinks: true });
	}
}

/** Copies the working tree at `root`, what is not committed yet included. */
export function makeCopy(root: string): { dir: string; remove: () => void } {
	for (const built of BUILT)
		if (!existsSync(join(root, built)))
			throw new Error(
				`${built} is not there. Run pnpm prisma generate, and pnpm --filter @retrospend/device-server build.`,
			);
	const dir = mkdtempSync(join(tmpdir(), "retrospend-guards-"));
	const git = (args: string[], cwd: string) =>
		execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 1 << 26 });
	const files = git(["ls-files", "-coz", "--exclude-standard"], root)
		.split("\0")
		.filter((file) => file && existsSync(join(root, file)));
	for (const file of files) {
		mkdirSync(dirname(join(dir, file)), { recursive: true });
		copyFileSync(join(root, file), join(dir, file), constants.COPYFILE_FICLONE);
	}
	for (const built of BUILT)
		cpSync(join(root, built), join(dir, built), { recursive: true });
	const homes = [
		"",
		...["packages", "apps"].flatMap((group) =>
			readdirSync(join(root, group)).map((name) => join(group, name)),
		),
	].map((home) => join(home, "node_modules"));
	for (const home of homes)
		if (existsSync(join(root, home))) relink(join(root, home), join(dir, home));
	// Some tools ask git where the repository begins.
	git(["init", "-q"], dir);
	return { dir, remove: () => rmSync(dir, { recursive: true, force: true }) };
}
