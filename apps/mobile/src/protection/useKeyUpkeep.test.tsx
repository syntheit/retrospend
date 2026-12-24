import type { RetrospendClient } from "@retrospend/api-client";
import { AppState } from "react-native";
import { act, renderHook } from "../../test/harness";
import { useKeyUpkeep } from "./useKeyUpkeep";

// What the hook asks for at the start and when the app comes back; what each
// of those does is key-holder.test.ts and state.test.ts.
let mockStatus = "none";
const mockSlot = {
	keepOnly: jest.fn(async () => undefined),
	load: jest.fn(async () => mockStatus),
	verify: jest.fn(async () => undefined),
	status: () => mockStatus,
};
const mockLoadState = jest.fn(async () => "unknown");
jest.mock("./key-holder", () => ({
	idOf: () => "id",
	keySlot: {
		keepOnly: (...a: unknown[]) => (mockSlot.keepOnly as jest.Mock)(...a),
		load: (...a: unknown[]) => (mockSlot.load as jest.Mock)(...a),
		verify: (...a: unknown[]) => (mockSlot.verify as jest.Mock)(...a),
		status: () => mockSlot.status(),
	},
}));
jest.mock("./state", () => ({
	protectionState: {
		load: (...a: unknown[]) => (mockLoadState as jest.Mock)(...a),
	},
}));

const BASE = "https://money.example.test";
const api = { protection: { keys: jest.fn() } } as unknown as RetrospendClient;
let back: ((next: string) => void) | null = null;
const remove = jest.fn();

beforeEach(() => {
	jest.clearAllMocks();
	jest.spyOn(AppState, "addEventListener").mockImplementation(((
		_name: string,
		listener: (next: string) => void,
	) => {
		back = listener;
		return { remove };
	}) as never);
});
afterEach(() => jest.restoreAllMocks());

const signedIn = () =>
	renderHook(() => useKeyUpkeep(BASE, "signedIn", "u1", api));
const comeBack = (next: string) => act(async () => back?.(next));

describe("useKeyUpkeep", () => {
	it("P06: reads the kept protection answer and the keys at the start", async () => {
		mockStatus = "ready";
		await signedIn();
		expect(mockLoadState).toHaveBeenCalledWith(`${BASE}|u1`);
		expect(mockSlot.load).toHaveBeenCalledWith("id");
		expect(mockSlot.verify).toHaveBeenCalledWith(
			{ baseUrl: BASE, userId: "u1" },
			api.protection,
		);
	});

	it("P06: reads the keys again when the app comes back and the keystore had not answered, and only then", async () => {
		mockStatus = "unreadable";
		const { unmount } = await signedIn();
		expect(mockSlot.load).toHaveBeenCalledTimes(1);
		await comeBack("background");
		expect(mockSlot.load).toHaveBeenCalledTimes(1);
		await comeBack("active");
		expect(mockSlot.load).toHaveBeenCalledTimes(2);
		mockStatus = "ready";
		await comeBack("active");
		expect(mockSlot.load).toHaveBeenCalledTimes(2);
		unmount();
		expect(remove).toHaveBeenCalledTimes(1);
	});
});
