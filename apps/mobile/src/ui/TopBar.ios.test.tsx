import type { ReactElement } from "react";
import { Dimensions, Platform } from "react-native";
import { TopBar } from "./TopBar.ios";

// A portrait iPad's tab bar floats over the middle of the navigation bar and
// covered the first of a page's buttons (Search on Home and Wealth), or the
// system took them all away. They stand on both sides of it where they do not
// fit after it (topBarRoom.test.ts), and together elsewhere.
const renderer = require("react-test-renderer");
const { act, create } = renderer;

type Side = (() => ReactElement) | undefined;
const mockBar: {
	options: { headerLeft?: Side; headerRight?: Side };
	menuLabel?: string;
} = { options: {} };
jest.mock("expo-router", () => ({
	Stack: {
		Screen: ({ options }: { options: object }) => {
			mockBar.options = options;
			return null;
		},
	},
}));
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
jest.mock("./AddButton", () => ({
	AddButton: ({ showLabel }: { showLabel?: boolean }) =>
		mockButton(showLabel ? "add with its word" : "add"),
}));
// The bell has three to read; so has the mark it hides behind.
jest.mock("./ActionBadge", () => ({
	ActionBadge: ({ count }: { count?: number }) =>
		count ? mockButton(`badge ${count}`) : null,
}));
jest.mock("./Menu", () => ({
	Menu: ({
		items,
		accessibilityLabel,
	}: {
		items: { label: string }[];
		accessibilityLabel?: string;
	}) => {
		mockBar.menuLabel = accessibilityLabel;
		return mockButton(`menu: ${items.map((item) => item.label).join(", ")}`);
	},
}));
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

const action = (name: string) => {
	const [id = "", count] = name.split(" ");
	return {
		id,
		icon: "Search",
		label: name,
		badge: count ? Number(count) : undefined,
		onPress: () => {},
	} as const;
};

/** The buttons on each side of the bar, in order. */
function sides(
	pad: boolean,
	width: number,
	actions = ["search"],
	overflow = ["Sort"],
) {
	isPad.mockReturnValue(pad);
	const now = Dimensions.get("window");
	act(() =>
		Dimensions.set({
			window: { ...now, width, height: 1000 },
			screen: { ...now, width, height: 1000 },
		}),
	);
	act(() => {
		create(
			<TopBar
				account={{ key: "user:a", name: "Ana" } as never}
				actions={actions.map(action)}
				overflow={overflow.map((label) => ({
					id: label,
					label,
					onPress: () => {},
				}))}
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
	for (const width of [744, 820])
		expect(sides(true, width)).toEqual({
			left: ["search", "menu: Sort"],
			right: ["add", "account"],
		});
});

it("does so on a 13-inch in portrait as well, with the word", () => {
	const home = ["search", "converter", "notifications"];
	expect(sides(true, 1032, home, [])).toEqual({
		left: home,
		right: ["add with its word", "account"],
	});
});

it("puts what a small iPad has no room for into the menu", () => {
	const home = ["search", "converter", "notifications"];
	expect(sides(true, 744, home, [])).toEqual({
		left: ["search", "menu: converter, notifications"],
		right: ["add", "account"],
	});
});

it("shows on the menu what a hidden button has to say, and says it", () => {
	const home = ["search", "converter", "notifications 3"];
	expect(sides(true, 744, home, []).left).toEqual([
		"search",
		"menu: converter, notifications 3",
		"badge 3",
	]);
	expect(mockBar.menuLabel).toBe("more, notifications 3");
	// In sight again, the bell has its own.
	expect(sides(true, 1032, home, []).left).toEqual(home);
	sides(true, 744, ["search", "converter", "notifications"], []);
	expect(mockBar.menuLabel).toBe("more");
});

it("keeps them together in landscape and on the iPhone", () => {
	expect(sides(true, 1376)).toEqual({
		left: [],
		right: ["search", "add with its word", "menu: Sort", "account"],
	});
	expect(sides(false, 402)).toEqual({
		left: [],
		right: ["search", "menu: Sort", "account"],
	});
});
