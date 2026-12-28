// First: it mocks the session before the screen loads it.
import "./harness";

import SignInScreen from "../app/sign-in";
import { act, mount, words } from "./harness";

// After a recovery the person lands on an empty sign-in screen: it says that
// the password is the new one now, for as long as they are there.
let mockParams: { password?: string; step?: string } = {};
/** The router gives an open screen other parameters. */
let mockDraw: () => void;
jest.mock("expo-router", () => ({
	Stack: { Screen: () => null },
	useLocalSearchParams: () => {
		const [, draw] = require("react").useState({});
		mockDraw = () => draw({});
		return mockParams;
	},
	useRouter: () => ({ push: jest.fn() }),
}));
jest.mock("@/auth/server-connection", () => ({
	useServerConnection: () => ({
		connection: { status: "connected", baseUrl: "https://srv.example" },
		disconnect: jest.fn(),
	}),
}));
jest.mock("@/ui/Button", () => require("./native").buttonMock);
jest.mock("@/ui/Screen", () => ({
	Screen: ({ children }: { children: unknown }) => children,
}));

it.each([
	["set", "Password changed. Sign in with the new one."],
	// A lost answer: nobody knows whether it was set, so it is not said.
	["linkSpent", "Sign in with your new password."],
	[undefined, "Sign in to srv.example."],
	["anything a link may carry", "Sign in to srv.example."],
])("password=%s says: %s", async (password, said) => {
	mockParams = { password };
	expect(words(await mount(<SignInScreen />))).toContain(said);
});

const DIGITS = "Enter the 6 digits from your authenticator app";

it("goes to the code when the recovery signed in and two-factor is on: the screen was open all the while", async () => {
	mockParams = {};
	const tree = await mount(<SignInScreen />);
	expect(words(tree)).not.toContain(DIGITS);
	// Forgot password went back to it.
	mockParams = { password: "set", step: "code" };
	act(() => mockDraw());
	expect(words(tree)).toContain(DIGITS);
	expect(words(tree)).toContain("Password changed");
	expect(words(tree)).not.toContain("Sign in with");
});

it("opens at the code too, and at the password for a recovery that could not sign in", async () => {
	mockParams = { password: "linkSpent", step: "code" };
	expect(words(await mount(<SignInScreen />))).toContain(DIGITS);
	mockParams = { password: "set" };
	expect(words(await mount(<SignInScreen />))).not.toContain(DIGITS);
});
