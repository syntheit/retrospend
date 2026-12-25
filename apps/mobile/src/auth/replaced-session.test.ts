// The keystore item of the replaced sessions, on its own. How the session uses
// it: leave.test.tsx, "signing in again while signed in".
const mockItems = new Map<string, string>();
let mockReads = 0;
jest.mock("@/lib/secure-store", () => ({
	secureStore: {
		getItemAsync: async () => {
			mockReads++;
			throw new Error("keystore");
		},
		setItemAsync: async (k: string, v: string) => void mockItems.set(k, v),
		deleteItemAsync: async (k: string) => void mockItems.delete(k),
	},
}));

import { forgetReplaced, noteReplaced } from "./replaced-session";

const BASE = "https://example.test";

it("is deleted without being read, so one that cannot be read goes too", async () => {
	await noteReplaced(BASE, "t");
	expect(mockItems.size).toBe(1);
	mockReads = 0;
	await forgetReplaced(BASE);
	expect(mockItems.size).toBe(0);
	expect(mockReads).toBe(0);
});
