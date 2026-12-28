/**
 * A person's username and address are written by one service,
 * `updateProfile` (services/profile.service.ts), behind one route per
 * transport. It walks the declared input of every write, so a second route
 * that takes them fails here until it is explained.
 */
import { describe, expect, it } from "vitest";
import { properties, writeInputs } from "~/test/write-inputs";

/** The writes that take all of these at the top of their input. */
const taking = (...keys: string[]) =>
	writeInputs()
		.filter(({ schema }) => {
			const paths = properties(schema).map((prop) => prop.path);
			return keys.every((key) =>
				paths.some((path) => path === key || path === `body.${key}`),
			);
		})
		.map(({ source }) => source)
		.sort();

const ROUTES = ["trpc profile.update", "v1 PATCH /profile"];

describe("the way to write a profile", () => {
	it("is one route per transport for the username", () => {
		expect(taking("username")).toEqual(ROUTES);
	});

	it("is the same one for the address, with the password", () => {
		expect(taking("email", "currentPassword")).toEqual(ROUTES);
	});
});
