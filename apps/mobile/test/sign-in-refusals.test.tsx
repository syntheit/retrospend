import { createElement } from "react";
import SignInScreen from "../app/sign-in";

// A sign-in that was stopped before anything was sent has no way past it: no
// button to go on, to reset what the phone remembers, or to open the server's
// web page beside the notice that says to stay off it.
const renderer = require("react-test-renderer");
const { act, create } = renderer;

const mockSignIn = jest.fn();
jest.mock("expo-router", () => ({
	Stack: { Screen: () => null },
	useLocalSearchParams: () => ({}),
	useRouter: () => ({ push: jest.fn() }),
}));
jest.mock("use-intl", () => ({
	useTranslations: () => (key: string) => key,
}));
jest.mock("@/theme", () => ({
	useTheme: () => require("@retrospend/tokens/theme").light,
}));
jest.mock("@/auth/server-connection", () => ({
	useServerConnection: () => ({
		connection: { status: "connected", baseUrl: "https://retrospend.app" },
		disconnect: jest.fn(),
	}),
}));
jest.mock("@/auth/session", () => ({
	useSession: () => ({
		state: { status: "signedOut" },
		signIn: (...args: unknown[]) => mockSignIn(...args),
		verifyCode: jest.fn(),
	}),
}));
jest.mock("@/ui/Button", () => ({
	Button: (props: Record<string, unknown>) =>
		require("react").createElement("Button", props),
}));
jest.mock("@/ui/Screen", () => ({
	Screen: ({ children }: { children: unknown }) =>
		require("react").createElement("View", null, children),
}));

interface Node {
	props: Record<string, unknown>;
}
async function setup() {
	let tree!: {
		root: {
			findAll(match: (n: Node) => boolean): Node[];
			findAllByType(type: unknown): Node[];
		};
	};
	act(() => {
		tree = create(createElement(SignInScreen));
	});
	const { TextInput } = require("react-native");
	const [email, password] = tree.root.findAllByType(TextInput);
	if (!email || !password) throw new Error("expected two fields");
	await act(async () => {
		(email.props.onChangeText as (v: string) => void)(" Ana@Example.com ");
		(password.props.onChangeText as (v: string) => void)("typed pw");
	});
	const labels = () =>
		tree.root.findAllByType("Button").map((b) => b.props.label);
	const press = async (label: string) => {
		const button = tree.root
			.findAllByType("Button")
			.find((b) => b.props.label === label);
		if (!button) throw new Error(`no button ${label}`);
		await act(async () => {
			await (button.props.onPress as () => Promise<void>)();
		});
	};
	const shows = (text: string) =>
		tree.root.findAll((n) => n.props.children === text).length > 0;
	const typeEmail = async (text: string) => {
		await act(async () => {
			(email.props.onChangeText as (v: string) => void)(text);
		});
	};
	return { labels, press, shows, typeEmail };
}

beforeEach(() => mockSignIn.mockReset());

const WAYS = ["submit", "forgot", "createAccount", "changeServer"];

describe("a sign-in that was stopped", () => {
	it.each(["protectionRefused", "serverTooOld", "network", "unknown"])(
		"%s adds no button",
		async (reason) => {
			const s = await setup();
			expect(s.labels()).toEqual(WAYS);
			mockSignIn.mockResolvedValueOnce({ status: "error", reason });
			await s.press("submit");
			expect(s.shows(`error.${reason}`)).toBe(true);
			expect(s.labels()).toEqual(WAYS);
		},
	);

	it("for an account that has not moved shows the notice, without the link to the server's page, until the email changes", async () => {
		const s = await setup();
		mockSignIn.mockResolvedValueOnce({ status: "error", reason: "notMoved" });
		await s.press("submit");
		for (const text of ["title", "body", "warning"])
			expect(s.shows(text)).toBe(true);
		expect(s.labels()).toEqual(WAYS.filter((w) => w !== "createAccount"));
		await s.typeEmail("bo@example.com");
		expect(s.shows("warning")).toBe(false);
		expect(s.labels()).toEqual(WAYS);
	});
});

it("a sign-in that rejects ends: the button is free again, and it says that it did not work", async () => {
	mockSignIn.mockRejectedValue(new Error("disk is full"));
	const s = await setup();
	await s.press("submit");
	expect(s.labels()).toContain("submit");
	expect(s.labels()).not.toContain("signingIn");
	expect(s.shows("error.unknown")).toBe(true);
});
