// First: it mocks the session before the screen loads it.
import "./harness";

import SignInScreen from "../app/sign-in";
import { mount, words } from "./harness";

// After a recovery the person lands on an empty sign-in screen: it says that
// the password is the new one now, for as long as they are there.
let mockParams: { password?: string; step?: string } = {};
jest.mock("expo-router", () => ({
	Stack: { Screen: () => null },
	useLocalSearchParams: () => mockParams,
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

it("opens at the code when the recovery signed in and two-factor is on", async () => {
	mockParams = { password: "set", step: "code" };
	const tree = await mount(<SignInScreen />);
	const said = words(tree);
	expect(said).toContain("Enter the 6 digits from your authenticator app");
	mockParams = { password: "set" };
	expect(words(await mount(<SignInScreen />))).not.toContain("6 digits");
});
