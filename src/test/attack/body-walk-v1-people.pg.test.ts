/** Every write of API v1 about projects, people and what they owe, with a stranger's ids and fields nobody asked for (body-walk.ts). */
import { vi } from "vitest";
import { isAboutPeople, itWalks } from "./body-walk";
import { v1Writes } from "./writes";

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
	"API v1, what people share",
	() => v1Writes().filter(isAboutPeople),
	60,
);
