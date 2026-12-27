/** Every write of API v1 but the budget's and those about people, with a stranger's ids and fields nobody asked for (body-walk.ts). */
import { vi } from "vitest";
import { isAboutPeople, isBudget, itWalks } from "./body-walk";
import { v1Writes } from "./writes";

// An export is made after the answer: its rows would land in the next call.
vi.mock("~/server/services/api-v1/export-run", () => ({
	runExportJob: async () => undefined,
}));
vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined, getAll: () => [] }),
}));
vi.mock("~/env", async (importOriginal) => {
	const actual = await importOriginal<typeof import("~/env")>();
	return {
		...actual,
		env: new Proxy(actual.env, {
			get: (target, key) =>
				key === "ADVANCED_PROTECTION_ENABLED" ? true : Reflect.get(target, key),
		}),
	};
});

itWalks(
	"API v1",
	() => v1Writes().filter((w) => !isBudget(w) && !isAboutPeople(w)),
	150,
);
