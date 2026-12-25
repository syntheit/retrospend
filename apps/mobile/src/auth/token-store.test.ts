import { createTokenStore, tokenKey } from "./token-store";

const mockItems = new Map<string, string>();
/** How many deletes go through before the process dies: nothing is written after. */
let mockDeletes = Number.POSITIVE_INFINITY;
const mockAlive = () => {
	if (mockDeletes <= 0) throw new Error("died");
};
jest.mock("@/lib/secure-store", () => ({
	secureStore: {
		getItemAsync: async (name: string) => mockItems.get(name) ?? null,
		setItemAsync: async (name: string, value: string) => {
			mockAlive();
			mockItems.set(name, value);
		},
		deleteItemAsync: async (name: string) => {
			mockAlive();
			mockDeletes -= 1;
			mockItems.delete(name);
		},
	},
}));

const BASE = "https://srv.example";
beforeEach(() => {
	mockItems.clear();
	mockDeletes = Number.POSITIVE_INFINITY;
});

it("calls only the token of the sign-in new", async () => {
	const tokens = createTokenStore(BASE);
	await tokens.set("mine");
	expect(await tokens.isNew("mine")).toBe(true);
	expect(await tokens.isNew("another")).toBe(false);
});

it("a clear takes the mark along", async () => {
	const tokens = createTokenStore(BASE);
	await tokens.set("mine");
	await tokens.clear();
	expect([...mockItems.keys()]).toEqual([]);
});

it("a clear the app dies in leaves no token without its mark", async () => {
	const tokens = createTokenStore(BASE);
	await tokens.set("mine");
	mockDeletes = 1;
	await expect(tokens.clear()).rejects.toThrow("died");
	// The next start finds nobody signed in.
	expect(mockItems.has(tokenKey(BASE))).toBe(false);
	expect(await createTokenStore(BASE).get()).toBeNull();
});
