import { describe, expect, it } from "vitest";
import * as z from "zod";
import { listContractRoutes } from "../common";
import { contract } from "../index";
import { inputPaths } from "./input-paths";
import { SEALED_FIELDS } from "./outgoing";
import { fieldsOf, ownFieldsOf, SERVER_FIELDS } from "./server-fields";
import { placeOf, SERVER_PART } from "./v1-places";

/** Every route a request of a protected account can go to. */
const sent = listContractRoutes(contract).filter(
	(route) => placeOf(route) === "server" || SERVER_PART[route.key.join(".")],
);

describe("the fields a protected account's phone may send", () => {
	it("are exactly the contract's, each listed by hand, for every route the server answers", () => {
		expect(sent.length).toBeGreaterThan(100);
		expect(
			Object.fromEntries(sent.map((r) => [r.key.join("."), inputPaths(r)])),
		).toEqual(
			Object.fromEntries(
				Object.keys(SERVER_FIELDS).map((name) => [name, fieldsOf(name)]),
			),
		);
	});

	it("marks as the person's own only what the guard knows by name, or a whole row", () => {
		for (const route of Object.keys(SERVER_FIELDS))
			for (const path of ownFieldsOf(route)) {
				if (path === "rows[].row.*") continue;
				const names = path.split(".");
				expect(
					names.some((name) => SEALED_FIELDS.has(name)),
					`${route} ${path}`,
				).toBe(true);
			}
	});

	it("marks every listed field that has the name of a sealed one, whatever is under it", () => {
		const unmarked = Object.keys(SERVER_FIELDS).flatMap((route) => {
			const own = ownFieldsOf(route);
			return fieldsOf(route)
				.filter((path) =>
					path
						.split(".")
						.some((name) => SEALED_FIELDS.has(name.replace(/\[\]$/, ""))),
				)
				.filter((path) => !own.includes(path))
				.map((path) => `${route} ${path}`);
		});
		expect(unmarked).toEqual([]);
	});

	it("reads fields at any depth of a schema", () => {
		const inputSchema = z
			.object({
				a: z.string(),
				list: z.array(z.object({ b: z.string().nullable() })),
				one: z.union([z.object({ c: z.number() }), z.null()]).optional(),
				any: z.record(z.string(), z.unknown()),
			})
			.refine(() => true);
		const route = { procedure: { "~orpc": { inputSchema } } } as never;
		expect(inputPaths(route)).toEqual([
			"a",
			"any.*",
			"list[].b",
			"one",
			"one.c",
		]);
	});
});
