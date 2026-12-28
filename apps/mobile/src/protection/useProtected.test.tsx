import { act, renderHook, world } from "../../test/harness";
import { protectionState } from "./state";
import { useMayBeProtected, useProtected } from "./useProtected";

jest.mock("@/lib/secure-store", () => ({
	secureStore: {
		getItemAsync: async () => null,
		setItemAsync: async () => undefined,
	},
}));
jest.mock("./plain-copies", () => ({
	clearPlainCopies: async () => undefined,
}));

const both = () => [useProtected(), useMayBeProtected()];
const SCOPE = () => {
	const { accountScope } = require("@/data/scope");
	return accountScope(world.baseUrl, world.me?.id);
};

it("may be protected until it is known not to be", async () => {
	const { result } = await renderHook(both);
	// Not even read yet, and then nothing there to read.
	expect(result.current).toEqual([false, true]);
	await act(async () => void (await protectionState.load(SCOPE())));
	expect(protectionState.peek(SCOPE())).toBe("unknown");
	expect(result.current).toEqual([false, true]);
	await act(
		async () =>
			void (await protectionState.learn(SCOPE(), { protection: "OFF" })),
	);
	expect(result.current).toEqual([false, false]);
	await act(
		async () =>
			void (await protectionState.learn(SCOPE(), { protection: "ON" })),
	);
	expect(result.current).toEqual([true, true]);
});
