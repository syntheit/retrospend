// The keystore item of the replaced sessions, on its own. How the session uses
// it: leave.test.tsx, "signing in again while signed in".
const mockItems = new Map<string, string>();
let mockReads = 0;
let mockIsLocked = true;
jest.mock("@/lib/secure-store", () => ({
	secureStore: {
		getItemAsync: async (k: string) => {
			mockReads++;
			if (mockIsLocked) throw new Error("keystore");
			return mockItems.get(k) ?? null;
		},
		setItemAsync: async (k: string, v: string) => void mockItems.set(k, v),
		deleteItemAsync: async (k: string) => void mockItems.delete(k),
	},
}));

import { endReplaced, forgetReplaced, noteReplaced } from "./replaced-session";

const BASE = "https://example.test";

it("is deleted without being read, so one that cannot be read goes too", async () => {
	await noteReplaced(BASE, "t");
	expect(mockItems.size).toBe(1);
	mockReads = 0;
	await forgetReplaced(BASE);
	expect(mockItems.size).toBe(0);
	expect(mockReads).toBe(0);
});

it("ends the sessions that were replaced, and never the one in use", async () => {
	mockIsLocked = false;
	await noteReplaced(BASE, "old");
	// A sign-in that came to nothing noted the one that goes on.
	await noteReplaced(BASE, "inUse");
	const ended: string[] = [];
	const endSession = async (token: string) => void ended.push(token);
	await endReplaced(BASE, { endSession }, "inUse");
	expect(ended).toEqual(["old"]);
	expect([...mockItems.values()]).toEqual(['["inUse"]']);
	// Nobody is signed in any more: that one ends too.
	await endReplaced(BASE, { endSession }, null);
	expect(ended).toEqual(["old", "inUse"]);
});
