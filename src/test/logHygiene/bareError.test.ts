// No server code and no script prints an error as it is (AGENTS.md 6.4, doors
// 6 and 7 of the review of 2026-12-27): see bareError.ts for what counts. The
// files come from the tree, so a new one is read without being named here.
import { readFileSync } from "node:fs";
import { relative } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { scanSources, withoutComments } from "../source-scan";
import { REPO_ROOT } from "../uiRules/paths";
import { bareErrors } from "./bareError";

vi.setConfig({ testTimeout: 60_000 });

const FILES = scanSources({
	roots: ["src", "scripts", "prisma"],
	include: /\.(ts|tsx|js|mjs)$/,
	exclude: /\.(test|spec)\.|\/__tests__\/|\/src\/test\/|\.d\.ts$/,
}).map((path) => ({
	file: relative(REPO_ROOT, path),
	src: readFileSync(path, "utf8"),
}));

/** Code of the browser prints to the person's own console. */
const inBrowser = (src: string) => /^\s*["']use client["']/m.test(src);

/** The calls that print an error on purpose, and why that shows nobody's data to anybody else. */
const ALLOWED: { file: string; call: string; why: string }[] = [
	{
		file: "src/lib/handle-error.ts",
		call: "error",
		why: "runs in the browser only (client components call it): the person's own console",
	},
	{
		file: "src/lib/normalize.ts",
		call: 'result.error.issues.map((i) => `${i.path.join(".")} ${i.code}`)',
		why: "the field and the kind of each problem, not its message",
	},
	{
		file: "scripts/one-time-password.ts",
		call: "${why(error)}",
		why: "why() answers with fixed sentences or the error's name",
	},
	{
		file: "scripts/sign-in-secret.ts",
		call: "error.message",
		why: "opens no database: its own sentences, or fetch's about the address it was given",
	},
	{
		file: "scripts/db-owner/cli.mjs",
		call: "db-owner: ${error instanceof Error ? error.message : error}",
		why: "runs in plain node before the app, and the start needs it: its own refusals, or Postgres' sentence about a role or a grant, never the detail that holds a row",
	},
	{
		file: "scripts/generate-crypto-icons-list.mjs",
		call: "Failed to generate supported crypto icons list",
		why: "lists picture files while building; it has no database",
	},
];
const isAllowed = (file: string, call: string) =>
	ALLOWED.some((a) => a.file === file && call.includes(a.call));

describe("no error is printed as it is", () => {
	it("reads the server, the API routes, the pages and the scripts", () => {
		const read = FILES.map((f) => f.file);
		for (const file of [
			"src/server/services/push/worker.ts",
			"src/app/api/upload/avatar/route.ts",
			"src/features/person/person-page.tsx",
			"src/instrumentation.ts",
			"scripts/db-owner/cli.mjs",
			"prisma/scripts/fix-wealth-corruption.ts",
		])
			expect(read).toContain(file);
	});

	it("in the server's code and the scripts", () => {
		const found = FILES.filter((f) => !inBrowser(f.src)).flatMap((f) =>
			bareErrors(f.src)
				.filter((e) => !isAllowed(f.file, e.call))
				.map((e) => `${f.file}:${e.line} [${e.name}] ${e.call}`),
		);
		expect(
			found,
			`print describeError(error) or errorCode(error) from ~/server/error-code instead:\n${found.join("\n")}\n`,
		).toEqual([]);
	});

	it("allows only calls that are there", () => {
		for (const { file, call, why } of ALLOWED) {
			const src = FILES.find((f) => f.file === file)?.src ?? "";
			const calls = bareErrors(src).map((e) => e.call);
			expect(
				calls.some((c) => c.includes(call)),
				file,
			).toBe(true);
			expect(why.length, file).toBeGreaterThan(20);
		}
	});

	it("makes every Prisma client where its own log is held back", () => {
		const makers = FILES.filter((f) =>
			/\bnew\s+PrismaClient\b/.test(withoutComments(f.src)),
		).map((f) => f.file);
		expect(makers).toEqual(["src/server/prisma-client.ts"]);
	});
});

describe("the scan", () => {
	it.each([
		'try {} catch (error) { console.error("failed", error); }',
		'x.catch((err) => console.error("failed", err));',
		'x.catch((oops) => console.error("failed", oops));',
		'x.catch((oops: unknown) =>\n\tconsole.error(\n\t\t"failed",\n\t\toops,\n\t),\n);',
		"x.catch(console.error);",
		'pool.on("error", (gone) => { console.error("ended", gone.message); });',
		'try {} catch (e) { console.warn("failed", { id, e }); }',
		'try {} catch (e) { console.warn("failed", { id, why: e }); }',
		"console.error(`failed: ${error}`);",
		"console.error(`failed: ${error instanceof Error ? error.message : error}`);",
		'console.error("failed", String(dbError));',
		'console.error("failed", error.stack);',
		'console.error("failed", error.cause);',
		'try {} catch (e) { const why = e instanceof Error ? e.message : ""; console.error(why); }',
		'try {} catch (e) { const a = e as Bad; const b = a; console.error("x", b); }',
		"console.error(errorCode(error), error);",
		'try {} catch (e) { const { message } = e as Error; console.error("x", message); }',
		'try {} catch ({ message }) { console.error("x", message); }',
		'x.catch(({ message: why }) => console.error("x", why));',
		'x.then(null, (oops) => console.error("x", oops));',
		"x.then((v) => use(v), (oops: unknown) => {\n\tconsole.error(oops);\n});",
		'const r = await Promise.allSettled(all); for (const p of r) console.error("x", p.reason);',
		"process.stderr.write(String(error));",
		"console.table([error]);",
		"const say = console.error;",
		"const { error: say } = console;",
		'console["error"](x);',
		'const r = parse(x); console.error("bad", r.error);',
	])("sees %s", (src) => {
		expect(bareErrors(src)).not.toEqual([]);
	});

	it.each([
		'try {} catch (error) { console.error("failed:", describeError(error)); }',
		"console.error(`failed for ${user.id}: ${errorCode(error)}`);",
		'console.error("the error of the last error", count);',
		"console.error(`busy: ${error.cause.name}`, error.code);",
		"console.error(`x: ${error instanceof Error ? error.name : typeof error}`);",
		'try {} catch (e) { const { code } = e as { code: string }; console.error("x", code); }',
		'x.then((v) => use(v), (oops) => console.error("x", errorCode(oops)));',
		"console.error(`rebuilt after a restore (${check.reason})`);",
		"process.stdout.write(url);",
		"// console.error(error)\nconsole.log(count);",
		"runVerify(pool, options, console.log);",
		'try {} catch (e) { const code = errorCode(e); console.error("x", code); }',
	])("lets through %s", (src) => {
		expect(bareErrors(src)).toEqual([]);
	});
});
