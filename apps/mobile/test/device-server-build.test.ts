/**
 * @jest-environment node
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

// The app embeds a file made from src/server (packages/device-server). It is
// not committed, so whatever starts Metro makes it first: an old copy would
// give a protected account old figures.

const app = join(__dirname, "..");
const read = (...path: string[]) => readFileSync(join(app, ...path), "utf8");
const BUILD = "pnpm --filter @retrospend/device-server build";

/** Each way to a build, and the step in it that carries or runs Metro. */
it.each([
	["scripts/ios-build.sh", "rsync -a --delete"],
	["scripts/android-release.sh", "./gradlew"],
	["scripts/android-debug.sh", "./gradlew"],
	["maestro/ops/build-apk.sh", "./gradlew"],
])("%s makes the device server before it builds the app", (script, step) => {
	const text = read(script);
	expect(text.indexOf(BUILD)).toBeGreaterThan(-1);
	expect(text.indexOf(BUILD)).toBeLessThan(text.indexOf(`${step} `));
});

it.each(["start", "android", "ios"])("pnpm %s makes it first", (name) => {
	const { scripts } = JSON.parse(read("package.json"));
	expect(scripts[name]).toMatch(new RegExp(`^${BUILD} && `));
});

it("CI makes it for both platforms", () => {
	const jobs = read("..", "..", ".github", "workflows", "mobile.yml").split(
		"expo prebuild",
	);
	expect(jobs).toHaveLength(3);
	for (const before of jobs.slice(0, 2)) expect(before).toContain(BUILD);
});
