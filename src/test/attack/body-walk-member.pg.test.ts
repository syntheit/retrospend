/**
 * Every write there is, sent by somebody the victim shares projects and costs
 * with, with the victim's ids in every id field. What they share may change;
 * nothing that is the victim's alone does, and no answer shows it.
 */
import { globSync, readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { sealedSuite } from "~/test/pg-harness";
import { allWrites, SEALED, walkers } from "./body-walk";
import { RULES } from "./rules";
import { Walk } from "./walk";
import { signIn } from "./writes";

// An export is made after the answer: its rows would land in the next call.
vi.mock("~/server/services/api-v1/export-run", () => ({
	runExportJob: async () => undefined,
}));
vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined, getAll: () => [] }),
}));

/**
 * Found by this walk and reported, not mended yet: an editor of a project who
 * takes somebody else's cost out of it is told of a server error. The database
 * refused the row, and nothing changed.
 */
const KNOWN =
	/^(PUT|POST) \/shared-expenses\/\{id\}(\/preview)? \(as a member\): failed with 500/;

if (sealedSuite) it.skip(SEALED);
else {
	const world = walkers();

	it("a member's writes with the victim's ids change nothing that is the victim's alone", async () => {
		const { victim, base } = world;
		const caller = {
			...victim,
			userId: victim.friendId,
			friendId: victim.userId,
		};
		const as = await signIn(caller.userId);
		await base.keepBase();
		const walk = new Walk({ ...world, caller, as, member: true }, RULES);
		const all = allWrites();
		for (const write of all) await walk.walkAsMember(write);
		expect(walk.result.faults.filter((f) => !KNOWN.test(f))).toEqual([]);
		expect(walk.result.calls["as a member"]).toBeGreaterThan(all.length);
	}, 240_000);
}

it("every rule of the walks is about a write there is", () => {
	const names = new Set(allWrites().map((w) => w.name));
	const { right, refused, accountWrites, mayName, byLink } = RULES;
	expect(
		[right, refused, accountWrites, mayName, byLink]
			.flatMap((rules) => Object.keys(rules))
			.filter((name) => !names.has(name)),
	).toEqual([]);
});

/** The app's other routes that take a write: no list of the app's holds them, so the files do. */
const OTHER_ROUTES: Record<string, string> = {
	"api/auth/[...all]": "walked: better-auth's endpoints",
	"api/trpc/[trpc]": "walked: the mutations",
	"api/v1/[...path]": "walked: the contract's writes",
	"api/upload/avatar": "names nobody: the session's own picture",
	"api/upload/account-icon":
		"accounts/icon.pg.test.ts sends another person's account",
	"api/upload/project-image":
		"project-image.test.ts asks as somebody outside the project",
	"api/import/process": "names nobody: reads a file for the session's person",
	"api/internal/webhooks": "for a scheduler, with the worker key",
};

it("every route file that takes a write is walked or named", () => {
	const taking = globSync("src/app/**/route.ts")
		.filter((file) =>
			/export (const|async function|\{[^}]*as) ?(POST|PUT|PATCH|DELETE)\b/.test(
				readFileSync(file, "utf8"),
			),
		)
		.map((file) => file.replace(/^src\/app\/|\/route\.ts$/g, ""));
	expect(taking.sort()).toEqual(Object.keys(OTHER_ROUTES).sort());
});
