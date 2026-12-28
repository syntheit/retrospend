/**
 * Builds dist/device-server.js: the server's own v1 handlers in one file the
 * phone app loads when it needs them. `pnpm --filter @retrospend/device-server
 * build` runs it, and every script that builds the app runs that first
 * (apps/mobile/test/device-server-build.test.ts), so Metro needs no setting of
 * its own and no build carries an old copy. The file is not committed; without
 * it Metro cannot resolve the import and the app does not build.
 *
 * Fails on a Node module or a package it cannot find, on an alias nothing
 * imports, on a name a stub does not have, and above the size budget.
 */
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	build,
	type ESTree,
	type Plugin,
	parseSync,
	type Rolldown,
} from "vite";
import { ALIASES, type Alias, GLOBALS, twinOf } from "./aliases";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const src = (file: string) => path.join(here, "src", file);

export const BUNDLE_PATH = path.join(here, "dist/device-server.js");
/** The bundle is parsed on a phone the first time a protected account opens. Raise it only for a reason. */
export const MAX_BYTES = 1_450_000;

const NODE = new Set(builtinModules);
/** `node:crypto` for "crypto" and "node:crypto"; null for what is not Node's. */
const nodeModule = (id: string): string | null =>
	id.startsWith("node:") ? id : NODE.has(id) ? `node:${id}` : null;

/** Marks a `never` alias; the file it stands for follows. */
export const NEVER = "\0never:";

/** The module of a `never` alias: the same names, each throwing when used. A re-export is left out, so importing one fails the build. */
function neverModule(file: string): string {
	const { program } = parseSync(
		file,
		readFileSync(path.join(root, file), "utf8"),
	);
	const isFunction = (node: ESTree.Node | null) =>
		node?.type === "ArrowFunctionExpression" ||
		node?.type === "FunctionExpression";
	const names = program.body.flatMap((node): [string, boolean][] => {
		if (node.type !== "ExportNamedDeclaration") return [];
		const made = node.declaration;
		if (
			made?.type === "FunctionDeclaration" ||
			made?.type === "ClassDeclaration"
		)
			return made.id ? [[made.id.name, true]] : [];
		if (made?.type !== "VariableDeclaration") return [];
		return made.declarations.flatMap((d): [string, boolean][] =>
			d.id.type === "Identifier" ? [[d.id.name, isFunction(d.init)]] : [],
		);
	});
	return [
		`import { neverFunction, neverValue } from ${JSON.stringify(src("stubs/never.ts"))};`,
		...names.map(
			([name, fn]) =>
				`export const ${name} = /* @__PURE__ */ ${fn ? "neverFunction" : "neverValue"}(${JSON.stringify(`${file}: ${name}`)});`,
		),
	].join("\n");
}

function aliasing(
	aliases: Readonly<Record<string, Alias>>,
	used: Set<string>,
	missing: Set<string>,
): Plugin {
	return {
		name: "device-server",
		enforce: "pre",
		async resolveId(id, importer, options) {
			if (!importer) return null;
			const node = nodeModule(id);
			const found = node
				? null
				: await this.resolve(id, importer, { ...options, skipSelf: true });
			const file = found && path.relative(root, found.id);
			const name = [node ?? id, file ?? ""].find((n) =>
				Object.hasOwn(aliases, n),
			);
			const alias = name === undefined ? undefined : aliases[name];
			if (name === undefined || !alias) {
				const twin = file && twinOf(file);
				if (twin) return path.join(root, twin);
				if (found) return found;
				missing.add(`${node ?? id} from ${path.relative(root, importer)}`);
				return { id, external: true };
			}
			used.add(name);
			if ("never" in alias) return NEVER + name;
			if ("use" in alias) return src(`stubs/${alias.use}`);
			const owner = path.join(root, "node_modules", alias.of, "package.json");
			return this.resolve(alias.package, realpathSync(owner), {
				skipSelf: true,
			});
		},
		load: (id) =>
			id.startsWith(NEVER) ? neverModule(id.slice(NEVER.length)) : null,
	};
}

/** The code of the bundle. `entry` and `aliases` are for the tests of the refusals above. */
export async function bundle({
	entry = src("entry.ts"),
	aliases = ALIASES,
	maxBytes = MAX_BYTES,
	extra,
}: {
	entry?: string;
	aliases?: Readonly<Record<string, Alias>>;
	maxBytes?: number;
	extra?: Plugin;
} = {}): Promise<string> {
	const used = new Set<string>();
	const missing = new Set<string>();
	const [out] = [
		await build({
			configFile: false,
			root,
			publicDir: false,
			logLevel: "silent",
			resolve: { tsconfigPaths: true, conditions: ["import", "default"] },
			define: { "process.env.NODE_ENV": '"production"' },
			plugins: [aliasing(aliases, used, missing), extra],
			build: {
				write: false,
				target: "es2022",
				minify: true,
				lib: { entry, formats: ["cjs"] },
				rolldownOptions: {
					transform: {
						inject: Object.fromEntries(
							Object.entries(GLOBALS).map(([name, [file, as]]) => [
								name,
								[src(file), as],
							]),
						),
					},
				},
			},
		}),
	].flat() as Rolldown.RolldownOutput[];
	const problems = [
		...[...missing].map((m) => `${m}: not on a phone, and no alias`),
		...Object.keys(aliases)
			.filter((name) => !used.has(name))
			.map((name) => `${name}: an alias nothing imports`),
	];
	const code = out?.output[0].code ?? "";
	if (code.length > maxBytes)
		problems.push(`${code.length} bytes, over the budget of ${maxBytes}`);
	if (problems.length > 0) throw new Error(problems.sort().join("\n"));
	return code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
	bundle().then(
		(code) => {
			mkdirSync(path.dirname(BUNDLE_PATH), { recursive: true });
			writeFileSync(BUNDLE_PATH, code);
			console.log(`${BUNDLE_PATH}: ${(code.length / 1e6).toFixed(2)} MB`);
		},
		(error: Error) => {
			console.error(error.message);
			process.exit(1);
		},
	);
