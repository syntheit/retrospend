/**
 * Prints the files of this repository that dist/device-server.js is made of,
 * one a line, as the bundler itself read them. CI builds the phone apps when
 * one of them changes (.github/scripts/pick-jobs.mjs).
 *
 *   pnpm --silent --filter @retrospend/device-server inputs
 */
import path from "node:path";
import { pathToFileURL } from "node:url";
import { bundle, NEVER } from "./build";

const root = path.resolve(import.meta.dirname, "../..");

export async function inputs(): Promise<string[]> {
	const files = new Set<string>();
	await bundle({
		extra: {
			name: "inputs",
			buildEnd() {
				for (const id of this.getModuleIds()) {
					// A module that never runs on a phone still gives the bundle its names.
					const file = id.startsWith(NEVER)
						? path.join(root, id.slice(NEVER.length))
						: (id.split("?")[0] ?? id);
					const own = path.isAbsolute(file) ? path.relative(root, file) : "..";
					if (!own.startsWith("..") && !own.includes("node_modules/"))
						files.add(own);
				}
			},
		},
	});
	return [...files].sort();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
	for (const file of await inputs()) console.log(file);
