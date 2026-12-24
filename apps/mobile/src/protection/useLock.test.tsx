import { act, renderHook, world } from "../../test/harness";
import { useLock } from "./useLock";

// When the unlock screen stands in for the app: only for an account the phone
// knows is protected and only when its keys are not here.
let mockProtection: string | null = null;
let mockKeys = "unread";
let mockOpening = false;
const mockTell = new Set<() => void>();
const mockSubscribe = (tell: () => void) => {
	mockTell.add(tell);
	return () => mockTell.delete(tell);
};
jest.mock("./state", () => ({
	protectionState: {
		peek: () => mockProtection,
		subscribe: (tell: () => void) => mockSubscribe(tell),
	},
}));
jest.mock("./key-holder", () => ({
	idOf: () => "id",
	keySlot: {
		status: () => mockKeys,
		subscribe: (tell: () => void) => mockSubscribe(tell),
	},
}));
jest.mock("./lifecycle", () => ({
	protectedAccount: {
		isOpening: () => mockOpening,
		subscribe: (tell: () => void) => mockSubscribe(tell),
	},
}));

const change = (next: () => void) =>
	act(async () => {
		next();
		for (const tell of [...mockTell]) tell();
	});

describe("useLock", () => {
	it.each([
		[null, "none", "reading"],
		["unprotected", "none", "open"],
		["unknown", "none", "open"],
		["protected", "unread", "reading"],
		["protected", "none", "locked"],
		["protected", "unreadable", "locked"],
		["protected", "ready", "open"],
		["protected", "keySetChanged", "open"],
	] as const)(
		"P07: protection %s with keys %s is %s",
		async (protection, keys, want) => {
			mockProtection = protection;
			mockKeys = keys;
			expect((await renderHook(useLock)).result.current).toBe(want);
		},
	);

	it("P07: opens when the keys arrive and locks when they are wiped", async () => {
		mockProtection = "protected";
		mockKeys = "none";
		const { result } = await renderHook(useLock);
		expect(result.current).toBe("locked");
		await change(() => {
			mockKeys = "ready";
		});
		expect(result.current).toBe("open");
		await change(() => {
			mockKeys = "none";
		});
		expect(result.current).toBe("locked");
	});

	it("shows nothing of a protected account until its store is open", async () => {
		mockProtection = "protected";
		mockKeys = "ready";
		mockOpening = true;
		const { result } = await renderHook(useLock);
		expect(result.current).toBe("reading");
		await change(() => {
			mockOpening = false;
		});
		expect(result.current).toBe("open");
	});

	it("is open when nobody is signed in on a server", async () => {
		mockProtection = "protected";
		mockKeys = "none";
		world.baseUrl = null;
		expect((await renderHook(useLock)).result.current).toBe("open");
	});
});
