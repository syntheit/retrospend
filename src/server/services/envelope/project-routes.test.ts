/**
 * Where a person's shares in a project count has one writer, project-routes.ts:
 * it keeps closed months as they are. A write of the setting anywhere else, or
 * the deletion of a membership that carries one, would move them. The list says
 * why each other place is safe, by file and the text of the call; an entry that
 * matches nothing fails.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(__dirname, "../../../..");
const WRITE =
	/projectParticipant\s*\.\s*(create|createMany|createManyAndReturn|update|updateMany|updateManyAndReturn|upsert|delete|deleteMany)\s*\(/g;
const RAW =
	/\b(UPDATE|DELETE\s+FROM|INSERT\s+INTO)\s+"?project_participant\b/gi;

interface Allowed {
	file: string;
	arg: string;
	reason: string;
}
const S = "src/server/services";
const ALLOWED: readonly Allowed[] = [
	{
		file: `${S}/envelope/project-routes.ts`,
		arg: "budgetRouting: c.routing",
		reason: "the writer",
	},
	{
		file: `${S}/project/members.service.ts`,
		arg: "where: { id: target.id }",
		reason:
			"leaving and removal: keepClosesOf runs first (project-routes.pg.test.ts)",
	},
	{
		file: `${S}/claim.service.ts`,
		arg: "where: { id: shadowMembership.id }",
		reason: "a ghost's membership: a ghost has no budget",
	},
	{
		file: `${S}/guest-migration.service.ts`,
		arg: "where: { id: guestParticipant.id }",
		reason: "a guest's membership: a guest has no budget",
	},
	{
		file: `${S}/user-deletion.service.ts`,
		arg: "DELETE FROM project_participant",
		reason: "the account goes, and its budget with it",
	},
	{
		file: `${S}/user-deletion-ghosts.ts`,
		arg: "where: { participantType, participantId }",
		reason: "a ghost's or a guest's membership: neither has a budget",
	},
];

function files(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
		const full = join(dir, e.name);
		if (["node_modules", "generated", "dist"].includes(e.name)) return [];
		if (e.isDirectory()) return e.name === "__tests__" ? [] : files(full);
		return /\.ts$/.test(e.name) && !/\.test\.ts$/.test(e.name) ? [full] : [];
	});
}

/** The text between the call's parentheses. */
function argsAt(text: string, open: number): string {
	let depth = 1;
	let i = open;
	while (depth > 0 && i < text.length) {
		const c = text[i++];
		if (c === "(") depth++;
		else if (c === ")") depth--;
	}
	return text.slice(open, i - 1).replace(/\s+/g, " ");
}

/** Every write of the setting and every deletion of a membership, with its text. */
function found() {
	return ["src/server", "packages", "scripts"].flatMap((dir) =>
		files(join(ROOT, dir)).flatMap((path) => {
			const text = readFileSync(path, "utf8");
			const file = relative(ROOT, path);
			const calls = [...text.matchAll(WRITE)].flatMap((m) => {
				const arg = argsAt(text, m.index + m[0].length);
				const deletes = m[1]?.startsWith("delete");
				return deletes || /budgetRouting|budgetEnvelopeId/.test(arg)
					? [{ file, arg }]
					: [];
			});
			const raw = [...text.matchAll(RAW)].map((m) => ({
				file,
				arg: text.slice(m.index, m.index + 200).replace(/\s+/g, " "),
			}));
			return [...calls, ...raw];
		}),
	);
}

describe("where a project counts", () => {
	it("is written by project-routes.ts, and a membership deleted, only where closed months are kept", () => {
		const hits = found();
		const allows = (a: Allowed, h: { file: string; arg: string }) =>
			a.file === h.file && h.arg.includes(a.arg);
		expect(hits.filter((h) => !ALLOWED.some((a) => allows(a, h)))).toEqual([]);
		expect(ALLOWED.filter((a) => !hits.some((h) => allows(a, h)))).toEqual([]);
	});
});
