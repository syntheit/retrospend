/** Every tRPC mutation but the budget's, and every better-auth endpoint, with a stranger's ids and fields nobody asked for (body-walk.ts). */
import { vi } from "vitest";
import { isBudget, itWalks } from "./body-walk";
import { authEndpoints, trpcWrites } from "./writes";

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
	"the web",
	() => [...trpcWrites(), ...authEndpoints()].filter((w) => !isBudget(w)),
	220,
);
