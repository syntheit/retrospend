import { KeyFlowError } from "@retrospend/crypto/client";
import {
	disabled,
	mount,
	pressAsync,
	type as typeInto,
	words,
	world,
} from "../../../test/harness";
import { UnlockScreen } from "./UnlockScreen";

// Unlock: the password goes to the key holder once, a refusal is said in
// words, and the recovery key and signing out are always there.
jest.mock("@/ui/Button", () => require("../../../test/native").buttonMock);
jest.mock("@/ui/Screen", () => ({
	Screen: ({ children }: { children: unknown }) => children,
}));
const mockPush = jest.fn();
jest.mock("expo-router", () => ({ useRouter: () => ({ push: mockPush }) }));
const mockUnlock = jest.fn();
const mockFor = jest.fn();
jest.mock("@/protection/key-holder", () => ({
	keyHolderFor: (account: unknown) => {
		mockFor(account);
		return { unlock: mockUnlock };
	},
}));
jest.mock("@/features/settings/protection/EnableSteps", () => ({
	StepError: ({ text }: { text: string | null }) => {
		const { Text } = require("react-native");
		return text ? require("react").createElement(Text, null, text) : null;
	},
}));
const mockAlert = jest.fn();
jest.mock("@/ui/alert", () => ({
	showAlert: (...a: unknown[]) => mockAlert(...a),
}));

const PROTECTION = { keys: jest.fn(), openKeys: jest.fn() };
beforeEach(() => {
	for (const m of [mockPush, mockUnlock, mockFor, mockAlert]) m.mockReset();
	world.api = { protection: PROTECTION } as never;
	Object.assign(world.me, { email: "ana@example.com" });
});

describe("UnlockScreen", () => {
	it("P07: hands the typed password to the account's key holder, once", async () => {
		const tree = await mount(<UnlockScreen />);
		expect(disabled(tree, "Unlock")).toBe(true);
		typeInto(tree, "Password", "Old passphrase 1");
		mockUnlock.mockResolvedValue(undefined);
		await pressAsync(tree, "Unlock");
		expect(mockFor).toHaveBeenCalledWith({
			baseUrl: "https://example.test",
			userId: "me1",
		});
		expect(mockUnlock.mock.calls).toEqual([["Old passphrase 1", PROTECTION]]);
	});

	it.each([
		["wrongPassword", "Wrong password"],
		["rateLimited", "Too many tries, wait a minute and try again."],
		["unavailable", "Couldn't finish. Try again."],
		["malformed", "Couldn't finish. Try again."],
	] as const)(
		"P07: says what %s means and lets the person try again",
		async (code, text) => {
			const tree = await mount(<UnlockScreen />);
			typeInto(tree, "Password", "x");
			mockUnlock.mockRejectedValue(new KeyFlowError(code));
			await pressAsync(tree, "Unlock");
			expect(words(tree)).toContain(text);
			expect(disabled(tree, "Unlock")).toBe(false);
			typeInto(tree, "Password", "xy");
			expect(words(tree)).not.toContain(text);
		},
	);

	it("P07: leads to the recovery flow with the account's email", async () => {
		const tree = await mount(<UnlockScreen />);
		await pressAsync(tree, "Use recovery key");
		expect(mockPush).toHaveBeenCalledWith({
			pathname: "/forgot-password",
			params: { email: "ana@example.com" },
		});
	});

	it("P07: signs out, asking first when changes have not synced", async () => {
		const tree = await mount(<UnlockScreen />);
		await pressAsync(tree, "Sign out");
		expect(world.signOut).toHaveBeenCalledTimes(1);
		world.unsynced = 2;
		await pressAsync(tree, "Sign out");
		expect(mockAlert).toHaveBeenCalledTimes(1);
		expect(world.signOut).toHaveBeenCalledTimes(1);
	});
});
