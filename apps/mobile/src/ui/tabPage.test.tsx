import { Platform, StyleSheet, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useLayoutClass } from "@/layout/useLayoutClass";
import { TabPage, useInPair } from "./ListDetail";
import { PaneSearch } from "./PaneBar";

// Home, Budget and Wealth: under the iPad's floating tab bar in portrait the
// page draws its own bar, since the tab bar covers the native one's buttons.
const renderer = require("react-test-renderer");
const { act, create } = renderer;

const mockHeader: { shown?: boolean } = {};
jest.mock("expo-router", () => ({
	Stack: {
		Screen: ({ options }: { options: { headerShown?: boolean } }) => {
			mockHeader.shown = options.headerShown;
			return null;
		},
	},
}));
jest.mock("@/layout/useLayoutClass", () => ({ useLayoutClass: jest.fn() }));
jest.mock("./PaneBar", () => ({ PaneSearch: () => null }));
jest.mock("./EmptyState", () => ({ EmptyState: () => null }));
jest.mock("@/theme", () => ({
	useTheme: () => require("@retrospend/tokens/theme").light,
}));

const mounts = jest.fn();
function Body() {
	const { useEffect } = require("react");
	useEffect(() => mounts(), []);
	return <Text>body</Text>;
}
const Bar = () => <Text>{useInPair() ? "row" : "native"}</Text>;

const page = (barBelow: boolean) => {
	jest.mocked(useLayoutClass).mockReturnValue({ barBelow } as never);
	return (
		<TabPage
			bar={<Bar />}
			search={{ value: "", onChange: () => undefined, placeholder: "Search" }}
		>
			<Body />
		</TabPage>
	);
};
const words = (tree: { root: { findAllByType(t: unknown): never[] } }) =>
	tree.root
		.findAllByType(Text)
		.map((n: { props: { children: string } }) => n.props.children);

const os = Platform.OS;
const isPad = jest.spyOn(
	Platform as unknown as { isPad: boolean },
	"isPad",
	"get",
);
beforeEach(() => {
	mounts.mockClear();
	mockHeader.shown = undefined;
	isPad.mockReturnValue(true);
});
afterEach(() => {
	Platform.OS = os;
});

it("draws the bar in a row of its own in portrait, above the page and clear of the tab bar", () => {
	Platform.OS = "ios";
	let tree: ReturnType<typeof create>;
	act(() => {
		tree = create(page(true));
	});
	expect(mockHeader.shown).toBe(false);
	expect(words(tree)).toEqual(["body", "row"]);
	const outer = tree.root.findAllByType(View)[0];
	expect(StyleSheet.flatten(outer.props.style).flexDirection).toBe(
		"column-reverse",
	);
	expect(tree.root.findByType(SafeAreaView).props.edges).toContain("top");
	expect(tree.root.findAllByType(PaneSearch)).toHaveLength(1);
});

it("gives the native bar back in landscape and keeps the page mounted over the turn", () => {
	Platform.OS = "ios";
	let tree: ReturnType<typeof create>;
	act(() => {
		tree = create(page(true));
	});
	act(() => tree.update(page(false)));
	expect(mockHeader.shown).toBe(true);
	expect(words(tree)).toEqual(["body", "native"]);
	expect(tree.root.findByType(SafeAreaView).props.edges).toEqual([]);
	expect(tree.root.findAllByType(PaneSearch)).toHaveLength(0);
	expect(mounts).toHaveBeenCalledTimes(1);
});

it.each(["android", "ios"] as const)(
	"adds nothing around a page on %s that is no iPad",
	(platform) => {
		Platform.OS = platform;
		isPad.mockReturnValue(false);
		let tree: ReturnType<typeof create>;
		act(() => {
			tree = create(page(false));
		});
		expect(words(tree)).toEqual(["body", "native"]);
		expect(tree.root.findAllByType(View)).toHaveLength(0);
		expect(mockHeader.shown).toBeUndefined();
	},
);
