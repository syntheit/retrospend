import { createMemoryStore } from "@/data/store";

let mockSignedIn: { baseUrl: string; meId: string } | null;
jest.mock("@/data/sqlite-store", () => ({
	phoneStore: { signedInAs: async () => mockSignedIn },
}));
jest.mock("expo-constants", () => ({ expoConfig: { version: "1" } }));
jest.mock("./apns", () => ({
	apns: {
		supported: true,
		permission: async () => "granted",
		setupCategories: async () => undefined,
		deviceToken: async () => "ab".repeat(32),
	},
}));
jest.mock("./local", () => ({ local: { supported: false } }));
jest.mock("./background", () => ({}));
jest.mock("./texts", () => ({}));

import { createEnabledStore } from "./enabled";
import { phoneControl } from "./phoneControl";

const ANA = { baseUrl: "https://s", meId: "ana" };

it.each([
	["Ana", ANA, 1],
	["Bo", { ...ANA, meId: "bo" }, 0],
	["Ana on another server", { ...ANA, baseUrl: "https://t" }, 0],
	["nobody", null, 0],
])(
	"Ana's phone is registered while %s is signed in: %#",
	async (_who, signedIn, times) => {
		mockSignedIn = signedIn;
		const store = createMemoryStore();
		await createEnabledStore(store).set(ANA);
		const register = jest.fn(async () => ({ id: "d" }));
		const api = { push: { register } } as never;
		await phoneControl({ store, api, who: ANA }).refresh();
		expect(register).toHaveBeenCalledTimes(times);
	},
);
