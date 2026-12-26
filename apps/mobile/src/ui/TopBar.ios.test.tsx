import type { ReactElement } from "react";
import { Platform } from "react-native";
import { useLayoutClass } from "@/layout/useLayoutClass";
import { TopBar } from "./TopBar.ios";

// A portrait iPad's tab bar floats over the middle of the navigation bar and
// covered the first of a page's buttons (Search on Home and Wealth). They
// stand on both sides of it there, and together after the title elsewhere.
const renderer = require("react-test-renderer");
const { act, create } = renderer;

type Side = (() => ReactElement) | undefined;
const mockBar: { options: { headerLeft?: Side; headerRight?: Side } } = {
	options: {},
};
jest.mock("expo-router", () => ({
	Stack: {
		Screen: ({ options }: { options: object }) => {
			mockBar.options = options;
			return null;
		},
	},
}));
jest.mock("@/layout/useLayoutClass", () => ({ useLayoutClass: jest.fn() }));
jest.mock("@/features/entry/AddEntryProvider", () => ({
	useOptionalAddEntry: () => ({ open: () => undefined }),
}));
jest.mock("@/theme", () => ({
	useTheme: () => require("@retrospend/tokens/theme").light,
}));
jest.mock("use-intl", () => ({ useTranslations: () => (key: string) => key }));
const mockButton = (label: string) => {
	const { Text } = require("react-native");
	return <Text>{label}</Text>;
};
jest.mock("./AccountButton", () => ({
	AccountButton: () => mockButton("account"),
}));
jest.mock("./AddButton", () => ({ AddButton: () => mockButton("add") }));
jest.mock("./Menu", () => ({ Menu: () => mockButton("menu") }));
jest.mock("./TopBarAction", () => ({
	TopBarAction: ({ label }: { label: string }) => mockButton(label),
}));
jest.mock("./ListDetail", () => ({ useInPair: () => false }));
jest.mock("./PaneBar", () => ({ PaneBar: () => null }));

const isPad = jest.spyOn(
	Platform as unknown as { isPad: boolean },
	"isPad",
	"get",
);

/** The buttons on each side of the bar, in order. */
function sides(pad: boolean, widthClass: "compact" | "medium" | "expanded") {
	isPad.mockReturnValue(pad);
	jest
		.mocked(useLayoutClass)
		.mockReturnValue({
			widthClass,
			columns: widthClass === "expanded",
		} as never);
	act(() => {
		create(
			<TopBar
				account={{ key: "user:a", name: "Ana" } as never}
				actions={[
					{ id: "search", icon: "Search", label: "search", onPress: () => {} },
				]}
				overflow={[{ id: "sort", label: "Sort", onPress: () => {} }]}
				title="Wealth"
			/>,
		);
	});
	const read = (side: Side) => {
		if (!side) return [];
		let tree: ReturnType<typeof create>;
		act(() => {
			tree = create(side());
		});
		return tree.root
			.findAllByType(require("react-native").Text)
			.map((n: { props: { children: string } }) => n.props.children);
	};
	return {
		left: read(mockBar.options.headerLeft),
		right: read(mockBar.options.headerRight),
	};
}

const os = Platform.OS;
beforeEach(() => {
	Platform.OS = "ios";
});
afterAll(() => {
	Platform.OS = os;
});

it("puts a portrait iPad's buttons on both sides of the tab bar", () => {
	expect(sides(true, "medium")).toEqual({
		left: ["search", "menu"],
		right: ["add", "account"],
	});
});

it("keeps them together in landscape and on the iPhone", () => {
	expect(sides(true, "expanded")).toEqual({
		left: [],
		right: ["search", "add", "menu", "account"],
	});
	expect(sides(false, "compact")).toEqual({
		left: [],
		right: ["search", "menu", "account"],
	});
});
