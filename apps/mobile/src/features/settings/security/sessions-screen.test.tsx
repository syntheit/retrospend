import { appAgent } from "@retrospend/domain/app-agent";
import { act, mount, wait, words, world } from "../../../../test/harness";
import { SessionsScreen } from "./SessionsScreen";

// Two phones of one person are told apart by what they call themselves, and the
// question before one is signed out says no more than is true.
let mockProtected = false;
jest.mock("@/protection/useProtected", () => ({
	useProtected: () => mockProtected,
}));
const mockAlert = jest.fn();
jest.mock("@/ui/alert", () => ({
	showAlert: (...a: unknown[]) => mockAlert(...a),
}));
jest.mock("@/ui/Glyph", () => ({ Glyph: () => null }));
jest.mock("@/ui/Screen", () => ({
	Screen: ({ children }: { children: unknown }) => children,
}));

const agent = (model: string) =>
	appAgent({ version: "0.5.0", model, system: "iOS 26.1" });
const session = (id: string, userAgent: string, current = false) => ({
	id,
	kind: "mobile",
	clientId: "retrospend-mobile",
	userAgent,
	current,
	createdAt: "2026-10-01T12:00:00.000Z",
	lastUsedAt: "2026-10-19T12:00:00.000Z",
});

beforeEach(() => {
	mockAlert.mockReset();
	mockProtected = false;
	const items = [
		session("a", agent("iPhone 17"), true),
		session("b", agent("iPhone 15")),
		session("c", "okhttp/4.12.0"),
	];
	world.api = {
		account: { sessions: async () => ({ items }) },
	} as never;
});

let shown: Awaited<ReturnType<typeof mount>> | undefined;
// A toast it still shows must not end after the test.
afterEach(() => act(() => shown?.unmount()));

async function show() {
	const tree = await mount(<SessionsScreen />);
	shown = tree;
	for (let i = 0; i < 100 && !words(tree).includes("iPhone 17"); i++)
		await wait(10);
	return tree;
}

it("names each phone by its model, and an app from before by its system", async () => {
	const said = words(await show());
	for (const name of ["iPhone 17", "iPhone 15", "Retrospend app on Android"])
		expect(said).toContain(name);
});

it.each([
	[
		true,
		"Sign out iPhone 15?",
		"It gets nothing new. What it already has can stay on it.",
	],
	[false, "iPhone 15", "Last used Oct 19, 2026. Signed in Oct 1, 2026."],
])("protected %s: asks %s", async (isOn, title, text) => {
	mockProtected = isOn;
	const tree = await show();
	const [row] = tree.root.findAll(
		(n) => n.props.title === "iPhone 15" && "onPress" in n.props,
	);
	act(() => (row?.props.onPress as undefined | (() => void))?.());
	expect(mockAlert.mock.calls[0]?.slice(0, 2)).toEqual([title, text]);
});
