import { KeyFlowError } from "@retrospend/crypto/client";
import {
	act,
	disabled,
	mount,
	pressAsync,
	type Tree,
	textOf,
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
const mockCanEnd = jest.fn();
const mockEnd = jest.fn();
jest.mock("@/protection/endProtection", () => ({
	canEndWithoutKeys: (...a: unknown[]) => mockCanEnd(...a),
	endProtectionWithoutKeys: (...a: unknown[]) => mockEnd(...a),
}));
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
const mockForget = jest.fn(async (_address: unknown) => undefined);
jest.mock("@/auth/device-records", () => ({
	forgetKeySet: (address: unknown) => mockForget(address),
}));
const mockAlert = jest.fn();
jest.mock("@/ui/alert", () => ({
	showAlert: (...a: unknown[]) => mockAlert(...a),
}));

const PROTECTION = { keys: jest.fn(), openKeys: jest.fn() };
beforeEach(() => {
	for (const m of [mockPush, mockUnlock, mockFor, mockAlert, mockEnd])
		m.mockReset();
	mockCanEnd.mockReset().mockResolvedValue(true);
	mockForget.mockClear();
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
		expect(mockFor).toHaveBeenCalledWith(
			expect.objectContaining({
				baseUrl: "https://example.test",
				userId: "me1",
			}),
		);
		expect(mockUnlock.mock.calls).toEqual([["Old passphrase 1", PROTECTION]]);
	});

	it.each([
		["wrongPassword", "Wrong password"],
		["rateLimited", "Too many tries, wait a minute and try again."],
		["unavailable", "Couldn't finish. Try again."],
		["malformed", "Couldn't finish. Try again."],
		// Never "sign in once on the web": a protected account has moved.
		["notMoved", "Couldn't finish. Try again."],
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

	it("leads to the recovery flow with the account's email", async () => {
		const tree = await mount(<UnlockScreen />);
		await pressAsync(tree, "Use recovery key");
		expect(mockPush).toHaveBeenCalledWith({
			pathname: "/forgot-password",
			params: { email: "ana@example.com" },
		});
	});

	it("signs out, asking first when changes have not synced", async () => {
		const tree = await mount(<UnlockScreen />);
		await pressAsync(tree, "Sign out");
		expect(world.signOut).toHaveBeenCalledTimes(1);
		world.unsynced = 2;
		await pressAsync(tree, "Sign out");
		expect(mockAlert).toHaveBeenCalledTimes(1);
		expect(world.signOut).toHaveBeenCalledTimes(1);
	});

	describe("when the server has no keys for the account", () => {
		const TURN_OFF = "Turn off protection on this phone";
		async function refused(code: "notFound" | "unavailable") {
			const tree = await mount(<UnlockScreen />);
			typeInto(tree, "Password", "x");
			mockUnlock.mockRejectedValue(new KeyFlowError(code));
			await pressAsync(tree, "Unlock");
			return tree;
		}
		const tapTurnOff = (tree: Tree) =>
			act(async () => {
				const link = tree.root.findAll(
					(n) =>
						n.props.accessibilityRole === "button" &&
						typeof n.props.onPress === "function" &&
						textOf(n) === TURN_OFF,
				)[0];
				if (!link) throw new Error("not offered");
				(link.props.onPress as () => void)();
			});
		type AlertButton = { text: string; style?: string; onPress?: () => void };

		it("says so and ends protection only when the person confirms", async () => {
			mockEnd.mockResolvedValue(true);
			const tree = await refused("notFound");
			expect(words(tree)).toContain(
				"This server has no keys for your account.",
			);
			expect(mockEnd).not.toHaveBeenCalled();
			await tapTurnOff(tree);
			expect(mockEnd).not.toHaveBeenCalled();
			const [title, body, buttons] = mockAlert.mock.calls[0] as [
				string,
				string,
				AlertButton[],
			];
			expect(title).toBe("Turn off protection on this phone?");
			expect(body).toBe(
				"If you didn't turn it off, don't continue. The server will be able to read new entries.",
			);
			expect(buttons[0]).toEqual({ text: "Cancel", style: "cancel" });
			expect(buttons[1]?.style).toBe("destructive");
			await act(async () => buttons[1]?.onPress?.());
			const account = {
				baseUrl: "https://example.test",
				userId: "me1",
				api: world.api,
			};
			expect(mockEnd.mock.calls).toEqual([[account]]);
			// The key set this phone knew the account by ends with it.
			expect(mockForget.mock.calls).toEqual([[account]]);
		});

		it("offers it for no other failure", async () => {
			expect(words(await refused("unavailable"))).not.toContain(TURN_OFF);
			expect(mockCanEnd).not.toHaveBeenCalled();
		});

		it.each([
			["it can't be ended here", async () => false],
			["nobody can tell", () => Promise.reject(new Error("locked"))],
		])(
			"does not offer it when %s: the recovery key and signing out are left",
			async (_, answer) => {
				mockCanEnd.mockImplementation(answer);
				const tree = await refused("notFound");
				expect(words(tree)).toContain(
					"This server has no keys for your account.",
				);
				expect(words(tree)).not.toContain(TURN_OFF);
				expect(disabled(tree, "Use recovery key")).toBe(false);
				expect(disabled(tree, "Sign out")).toBe(false);
			},
		);

		it("says when it could not be ended", async () => {
			mockEnd.mockRejectedValue(new Error("full"));
			const tree = await refused("notFound");
			await tapTurnOff(tree);
			const buttons = mockAlert.mock.calls[0]?.[2] as AlertButton[];
			await act(async () => buttons[1]?.onPress?.());
			expect(words(tree)).toContain("Couldn't finish. Try again.");
			expect(mockForget).not.toHaveBeenCalled();
		});
	});
});
