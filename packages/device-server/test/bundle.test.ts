import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { contract } from "@retrospend/api-contract";
import { listContractRoutes } from "@retrospend/api-contract/common";
import { placeOf } from "@retrospend/api-contract/protection-places";
import { parseSync } from "vite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Prisma } from "~prisma";
import { HELD_MODELS, SCHEMA_FILE } from "../../device-db/scripts/gen-schema";
import { ALIASES } from "../aliases";
import { bundle, MAX_BYTES } from "../build";
import type { HandlerCall, Outcome } from "../src";
import { freeNames } from "./free-names";
import { ledger, NOW, USER, ZONE } from "./ledger";
import { loadOnPhone, PHONE_GLOBALS } from "./phone";

const delegateOf = (model: string) =>
	(model[0] as string).toLowerCase() + model.slice(1);
/**
 * SQL, and tables a phone does not hold, that are in the bundle all the same,
 * each with why no personal route gets there. Anything else belongs in a
 * function of an `X.sql.ts`, with its twin.
 */
const NEVER_ASKED: Readonly<Record<string, string>> = {
	"EXTRACT(YEAR FROM date)":
		"getFilterOptions, a method of a class others are used of: the web page's",
	'SELECT st."epoch"':
		"GET /figures adds the sync's stamps only for a caller with the `sync` scope, and run.ts gives the phone's none (tested below)",
	'SELECT DISTINCT "currency", "type"':
		"The list of currencies: public rates, which the server answers",
	'SELECT "id", "title", "date", "amount"::text':
		"The search on a server whose text is open; stubs/db.ts says it is not",
	".inviteCode.find": "phone-routes.ts gives the export an empty one",
	".notificationPreference.find":
		"phone-routes.ts gives the export an empty one",
	".appSettings.upsert":
		"Whether the server sends mail: stubs/env.ts has no mail host, so it is not asked",
};

/** The relations of the tables a phone holds to ones it does not, by the name a query uses. */
function relationsAway(): ReadonlySet<string> {
	const held = new Set<string>(HELD_MODELS);
	const models = new Set<string>(Object.values(Prisma.ModelName));
	const schema = readFileSync(SCHEMA_FILE, "utf8");
	return new Set(
		[...schema.matchAll(/^model (\w+) \{\n([\s\S]*?)^\}/gm)]
			.filter(([, name = ""]) => held.has(name))
			.flatMap(([, , body = ""]) => [...body.matchAll(/^\s+(\w+)\s+(\w+)/gm)])
			.filter(([, , type = ""]) => models.has(type) && !held.has(type))
			.map(([, field = ""]) => field),
	);
}

/** What a query says of a relation, or says it under. */
const OF_A_RELATION = new Set(
	`select include omit where orderBy take skip cursor distinct _count
	some every none is isNot AND OR NOT data create createMany connect
	connectOrCreate update updateMany upsert delete deleteMany set disconnect`.split(
		/\s+/,
	),
);

/**
 * Where the code asks for one of these relations. Some of them are plain words
 * (`accounts`), so only a property counts that has what a query gives one
 * (`true`, or an object of a query's own words) or that stands under such a word.
 */
function relationsAsked(source: string, names: ReadonlySet<string>): string[] {
	type Node = { type: string; [key: string]: unknown };
	const keyOf = (p: Node) => {
		const key = p.key as Node | undefined;
		return p.computed ? undefined : ((key?.name ?? key?.value) as string);
	};
	const isQuery = (value: Node): boolean => {
		if (value.type === "Literal") return value.value === true;
		// How the build writes `true`.
		if (value.type === "UnaryExpression")
			return (value.argument as Node).value === 0;
		const inside = (value.properties ?? []) as Node[];
		return (
			inside.length > 0 &&
			inside.every((p) => OF_A_RELATION.has(keyOf(p) ?? ""))
		);
	};
	const found: string[] = [];
	const walk = (node: unknown, under: string | undefined): void => {
		if (Array.isArray(node)) for (const one of node) walk(one, under);
		if (node === null || typeof node !== "object" || Array.isArray(node))
			return;
		const here = node as Node;
		if (here.type !== "Property") {
			const inner = /^(Object|Array|Conditional|Logical)Expression$|^Spread/;
			const word = inner.test(here.type) ? under : undefined;
			for (const child of Object.values(here)) walk(child, word);
			return;
		}
		const key = keyOf(here);
		if (
			key &&
			names.has(key) &&
			(OF_A_RELATION.has(under ?? "") || isQuery(here.value as Node))
		)
			found.push(`the relation ${key}`);
		walk(here.value, key);
	};
	walk(parseSync("bundle.js", source).program.body, undefined);
	return found;
}

let code: string;
beforeAll(async () => {
	code = await bundle();
}, 60_000);

// In dist, which every test that reads the source tree skips: one of them
// listed a file here that was gone when it opened it.
const DIST = path.join(import.meta.dirname, "../dist");
mkdirSync(DIST, { recursive: true });
const scratch = mkdtempSync(path.join(DIST, "tmp-"));
/** `~/server`, which tsconfig does not give a file in dist. */
const SERVER = path.join(import.meta.dirname, "../../../src/server");
afterAll(() => rmSync(scratch, { recursive: true }));
/** The refusal of a bundle whose entry is `source`. */
async function refusal(
	source: string,
	options: Parameters<typeof bundle>[0] = {},
): Promise<string> {
	const entry = path.join(scratch, "entry.ts");
	writeFileSync(entry, source);
	return bundle({ aliases: {}, ...options, entry }).then(
		() => "built",
		(error: Error) => error.message,
	);
}

const open = () => {
	const { bundle: device, context } = loadOnPhone(code);
	const db = device.createDeviceDb();
	db.load(ledger());
	const run = (call: Partial<HandlerCall> & Pick<HandlerCall, "route">) =>
		device.handlers.run(db, {
			input: {},
			at: NOW,
			seed: "one seed",
			userId: USER,
			timeZone: ZONE,
			...call,
		});
	const previewed = (write: () => Promise<Outcome>) =>
		device.handlers.preview(db, {
			...{ write, at: NOW, userId: USER, timeZone: ZONE },
		});
	return { run, previewed, context };
};
const EXPENSE = {
	title: "Bread",
	amount: "5",
	currency: "USD",
	date: "2026-10-14",
	categoryId: "ccat00000000000000000000a",
};
const create = { route: ["expenses", "create"], input: EXPENSE };
const list = { route: ["expenses", "list"], input: { limit: 50 } };

describe("the build", () => {
	it("stays under the size budget", () => {
		expect(code.length).toBeLessThan(MAX_BYTES);
	});

	it("needs no global a phone lacks", () => {
		// Zod makes these two itself, and shares them with the app's own copy.
		const own = ["__zod_globalConfig", "__zod_globalRegistry"];
		expect(
			freeNames(code).filter((n) => !PHONE_GLOBALS.has(n) && !own.includes(n)),
		).toEqual([]);
	});

	it("asks the phone's database nothing it has no answer for", () => {
		const held = new Set(HELD_MODELS.map((name) => delegateOf(name)));
		const models = Object.values(Prisma.ModelName)
			.map(delegateOf)
			.filter((name) => !held.has(name));
		const calls = new RegExp(
			`\\.(${models.join("|")})\\.(?:find|create|update|delete|upsert|count|aggregate|groupBy)\\w*\\(`,
			"g",
		);
		const asked = [
			...[...code.matchAll(/\.\$(?:query|execute)Raw/g)].map(({ index }) =>
				code.slice(index, index + 400).replace(/\s+/g, " "),
			),
			...[...code.matchAll(calls)].map(([call]) => call),
			...relationsAsked(code, relationsAway()),
		];
		const known = Object.keys(NEVER_ASKED);
		expect(asked.filter((a) => !known.some((k) => a.includes(k)))).toEqual([]);
		// An entry stands for one place, and one nothing needs goes.
		expect(
			known.map((k) => [k, asked.filter((a) => a.includes(k)).length]),
		).toEqual(known.map((k) => [k, 1]));
	});

	it("fails on a Node module with no alias", async () => {
		const message = await refusal(
			`import { readFileSync } from "node:fs"; export const x = readFileSync;`,
		);
		expect(message).toMatch(/^node:fs from .*entry\.ts: not on a phone/);
	});

	it("fails on a server module a personal route starts to import, by the Node modules it brings", async () => {
		expect(
			await refusal(`export { sendEmail } from "${SERVER}/mailer";`),
		).toMatch(/node:net from .*nodemailer/);
	});

	it("fails on a package it cannot find", async () => {
		expect(await refusal(`export * from "no-such-package";`)).toMatch(
			/^no-such-package from /,
		);
	});

	it("fails on an alias nothing imports", async () => {
		const aliases = {
			"src/server/mailer.ts": { never: true, why: "" },
		} as const;
		expect(await refusal("export const x = 1;", { aliases })).toBe(
			"src/server/mailer.ts: an alias nothing imports",
		);
	});

	it("fails above the budget", async () => {
		expect(
			await refusal(`export const x = "0123456789";`, { maxBytes: 10 }),
		).toMatch(/bytes, over the budget of 10$/);
	});

	it("fails when a stub lacks a name, and gives a `never` module's names a throw", async () => {
		const lacks = await refusal(`export { randomInt } from "node:crypto";`, {
			aliases: { "node:crypto": { use: "crypto.ts", why: "" } },
		});
		expect(lacks).toMatch(/randomInt/);

		const entry = path.join(scratch, "never.ts");
		writeFileSync(
			entry,
			`import { AdminFailureError, smtpFailure } from "${SERVER}/services/admin-failure";
			export const asked = new Error("x") instanceof AdminFailureError;
			export const call = () => smtpFailure(null);`,
		);
		const built = await bundle({
			entry,
			aliases: {
				"src/server/services/admin-failure.ts": { never: true, why: "" },
			},
		});
		const module = { exports: {} as { asked: boolean; call(): void } };
		vm.runInNewContext(`(function (module, exports) {${built}\n})`)(
			module,
			module.exports,
		);
		expect(module.exports.asked).toBe(false);
		expect(() => module.exports.call()).toThrow(
			"admin-failure.ts: smtpFailure never runs on a device",
		);
	});

	it("gives a reason for every alias", () => {
		for (const [name, { why }] of Object.entries(ALIASES))
			expect([name, why.length > 0]).toEqual([name, true]);
	});
});

describe("a run", () => {
	it("has a handler for every personal route, and only for those", async () => {
		const { run } = open();
		vi.spyOn(console, "warn").mockImplementation(() => undefined);
		for (const route of listContractRoutes(contract)) {
			const outcome = await run({ route: route.key });
			const code = outcome.ok ? "ok" : outcome.error.code;
			if (placeOf(route) === "phone")
				expect([route.key, code]).not.toEqual([
					route.key,
					expect.stringMatching(/^(not_implemented|protected_account)$/),
				]);
			else expect([route.key, code]).toEqual([route.key, "protected_account"]);
		}
	});

	it("reads figures without the sync's stamps, which only SQL can tell", async () => {
		const outcome = await open().run({
			route: ["figures", "read"],
			input: { ids: "netWorth" },
		});
		expect(outcome).toMatchObject({
			ok: true,
			value: { figures: [{ id: "netWorth" }] },
		});
		expect(outcome.ok && outcome.value).not.toHaveProperty("basis");
	});

	it("gives the same answer and the same rows for the same seed and time", async () => {
		const [a, b] = [open(), open()];
		const first = await a.run(create);
		expect(first.ok).toBe(true);
		expect(await b.run(create)).toEqual(first);
		expect(await b.run(list)).toEqual(await a.run(list));
	});

	it("makes the same database ids whatever ran before", async () => {
		const account = (name: string, seed: string) => ({
			route: ["accounts", "create"],
			input: { name, type: "CASH", currency: "ARS", balance: "10" },
			seed,
		});
		const { run } = open();
		const made = await run(account("Cash", "one"));
		const other = open();
		await other.run(account("Bank", "two"));
		await other.run(account("Safe", "three"));
		const id = (outcome: typeof made) =>
			outcome.ok && (outcome.value as { result: { id: string } }).result.id;
		expect(id(made)).toMatch(/^c/);
		expect(id(await other.run(account("Cash", "one")))).toBe(id(made));
	});

	it("makes other ids from another seed", async () => {
		const id = async (seed: string) => {
			const made = await open().run({ ...create, seed });
			return made.ok && (made.value as { expense: { id: string } }).expense.id;
		};
		expect(await id("a")).toMatch(/^[0-9a-f-]{36}$/);
		expect(await id("a")).not.toBe(await id("b"));
	});

	it("reads the action's time, not the phone's, and leaves the phone's clock alone", async () => {
		const { run, context } = open();
		vm.runInContext(
			`{ const Real = Date; globalThis.Date = class extends Real {
				constructor(...a) { if (!a.length) throw new Error("read the phone's clock"); super(...a); }
				static now() { throw new Error("read the phone's clock"); } }; }`,
			context,
		);
		const made = await run(create);
		expect(made).toMatchObject({
			ok: true,
			value: { expense: { createdAt: NOW, updatedAt: NOW } },
		});
		expect(await run(list)).toMatchObject({ value: { today: "2026-10-16" } });
	});

	it("runs one at a time: each keeps its own clock and seed", async () => {
		const { run } = open();
		const times = ["2026-10-15T15:00:00.000Z", "2026-10-15T16:00:00.000Z"];
		const made = await Promise.all(
			times.map((at) => run({ ...create, at, seed: at })),
		);
		expect(
			made.map(
				(m) =>
					m.ok &&
					(m.value as { expense: { createdAt: string } }).expense.createdAt,
			),
		).toEqual(times);
	});

	it("refuses a handler that calls a handler, and the next run goes on", async () => {
		const { bundle: device } = loadOnPhone(code);
		const good = device.createDeviceDb();
		good.load(ledger());
		const who = { at: NOW, seed: "s", userId: USER, timeZone: ZONE };
		const nested = {
			...good,
			client: new Proxy(
				{},
				{
					get: () => () => device.handlers.run(good, { ...list, ...who }),
				},
			),
		};
		vi.spyOn(console, "warn").mockImplementation(() => undefined);
		expect(
			await device.handlers.run(nested, { ...list, ...who }),
		).toMatchObject({ ok: false, error: { code: "internal" } });
		expect((await device.handlers.run(good, { ...list, ...who })).ok).toBe(
			true,
		);
	});

	it("runs a preview and keeps nothing of it", async () => {
		const { run } = open();
		const before = await run(list);
		const preview = await run({
			...create,
			route: ["expenses", "previewCreate"],
		});
		expect(preview.ok).toBe(true);
		expect(await run(list)).toEqual(before);
	});

	it("previews a write that is no route as the preview of a route does, and says what stays", async () => {
		const { run, previewed } = open();
		const asked = await run({
			...create,
			route: ["expenses", "previewCreate"],
		});
		type Lines = { id: string }[];
		const { changes } = (asked as { value: { changes: Lines } }).value;
		expect(changes.length).toBeGreaterThan(0);
		// The write takes a turn of its own, as the check of a kept movement does.
		const outcome = await previewed(() => run(create));
		expect(outcome).toMatchObject({ ok: true, value: { changes } });
		const { unchanged } = (outcome as { value: { unchanged: Lines } }).value;
		expect(unchanged.map(({ id }) => id)).toEqual(
			expect.arrayContaining(["netWorth", "accounts.balance"]),
		);
	});

	it("answers the refusal of a write it previews as it is", async () => {
		const error = { code: "month_closed", status: 409 };
		const refused = async () => ({ ok: false, error }) as const;
		expect(await open().previewed(refused)).toEqual({ ok: false, error });
	});

	it("refuses input the contract refuses, field by field", async () => {
		const outcome = await open().run({ ...create, input: { title: "x" } });
		expect(outcome).toMatchObject({
			ok: false,
			error: {
				code: "validation_failed",
				status: 400,
				data: {
					errors: expect.arrayContaining([
						expect.objectContaining({ path: "amount" }),
					]),
				},
			},
		});
	});

	it("refuses a run with no time or no seed", async () => {
		const { run } = open();
		await expect(run({ ...create, at: "soon" })).rejects.toThrow(
			"needs a time",
		);
		await expect(run({ ...create, seed: "" })).rejects.toThrow("needs a seed");
		// And the next one still runs.
		expect((await run(list)).ok).toBe(true);
	});

	it("says which route broke inside, and never the error's own words", async () => {
		const { bundle: device, context } = loadOnPhone(code);
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		warn.mockClear();
		const broken = {
			...device.createDeviceDb(),
			client: new Proxy(
				{},
				{
					get: () => {
						throw vm.runInContext(`new Error("Bread, 5 USD")`, context);
					},
				},
			),
		};
		const outcome = await device.handlers.run(broken, {
			...list,
			at: NOW,
			seed: "s",
			userId: USER,
			timeZone: ZONE,
		});
		expect(outcome).toMatchObject({
			ok: false,
			error: { code: "internal", status: 500 },
		});
		expect(JSON.stringify([outcome, warn.mock.calls])).not.toContain("Bread");
		expect(warn).toHaveBeenCalledWith("[device server] expenses.list", {
			error: "Error",
		});
	});
});
