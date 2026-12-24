import { act, mount, type TestNode } from "../../test/harness";
import { Menu as AndroidMenu } from "./Menu.android";
import { Menu as IosMenu } from "./Menu.ios";
import { RowMenu as AndroidRowMenu } from "./RowMenu.android";
import { RowMenu as IosRowMenu } from "./RowMenu.ios";
import type { MenuItem } from "./types";

// An action that cannot be used now: the system menu draws it disabled with
// its reason as a second line, on both platforms and in both menus.
jest.mock("@expo/ui/swift-ui", () => {
	const { createElement } = require("react");
	const part = (name: string) => (props: Record<string, unknown>) =>
		createElement(name, props, props.children);
	const names = ["Button", "Group", "HStack", "Host", "Image", "Menu"];
	const kit: Record<string, unknown> = Object.fromEntries(
		[...names, "RNHostView", "Text", "Toggle"].map((n) => [n, part(`S${n}`)]),
	);
	kit.ContextMenu = Object.assign(part("ContextMenu"), {
		Items: part("Items"),
		Trigger: part("Trigger"),
	});
	return kit;
});
jest.mock(
	"@expo/ui/swift-ui/modifiers",
	() =>
		new Proxy(
			{},
			{
				get: (_, name) =>
					name === "shapes"
						? new Proxy({}, { get: () => () => ({}) })
						: (value = true) => ({ [name as string]: value }),
			},
		),
);
jest.mock("@expo/ui/jetpack-compose", () => {
	const { createElement } = require("react");
	const part = (name: string) => (props: Record<string, unknown>) =>
		createElement(name, props, props.children);
	const names = ["Box", "Column", "HorizontalDivider", "RNHostView", "Text"];
	const kit: Record<string, unknown> = Object.fromEntries(
		[...names, "TextButton"].map((n) => [n, part(`C${n}`)]),
	);
	kit.DropdownMenu = Object.assign(part("DropdownMenu"), {
		Items: part("Items"),
		Trigger: part("Trigger"),
	});
	kit.DropdownMenuItem = Object.assign(part("DropdownMenuItem"), {
		Text: part("ItemText"),
		LeadingIcon: part("LeadingIcon"),
		TrailingIcon: part("TrailingIcon"),
	});
	return kit;
});
jest.mock(
	"@expo/ui/jetpack-compose/modifiers",
	() => new Proxy({}, { get: () => () => ({}) }),
);
jest.mock("./NativeHost", () => ({
	NativeHost: ({ children }: { children: unknown }) => children,
}));
jest.mock("./Glyph", () => ({ Glyph: () => null }));
jest.mock("./hostQueue", () => ({ whenIdle: (run: () => void) => run() }));
jest.mock("./transient", () => ({ useTransient: () => undefined }));
jest.mock("expo-haptics", () => ({
	AndroidHaptics: {},
	performAndroidHapticsAsync: async () => undefined,
}));

const run = jest.fn();
const items: MenuItem[] = [
	{ id: "open", label: "Rename", onPress: run },
	{
		id: "export",
		label: "Export expenses (CSV)",
		icon: "Download",
		onPress: run,
		disabledReason: "Off while protected",
	},
];
const strings = (node: TestNode): string[] =>
	node.children.flatMap((c) => (typeof c === "string" ? [c] : strings(c)));
const of = (root: TestNode, type: string) =>
	root.findAll((n) => n.type === type);

describe("iOS", () => {
	const check = (root: TestNode) => {
		const [open, locked] = of(root, "SButton");
		expect(open?.props.label).toBe("Rename");
		expect(open?.props.onPress).toBe(run);
		expect(open?.props.modifiers).toBeUndefined();
		// Two texts and no label: the system draws the second as the subtitle.
		expect(locked?.props.label).toBeUndefined();
		expect(locked && strings(locked)).toEqual([
			"Export expenses (CSV)",
			"Off while protected",
		]);
		expect(locked?.props.modifiers).toEqual([{ disabled: true }]);
		expect(locked?.props.onPress).toBeUndefined();
	};
	it("shows the reason in a menu", async () => {
		check((await mount(<IosMenu items={items} label="More" />)).root);
	});
	it("shows the reason in a row's menu, and says it", async () => {
		const tree = await mount(<IosRowMenu items={items}>{null}</IosRowMenu>);
		const view = tree.root.findAll((n) => "onLayout" in n.props)[0];
		await act(async () =>
			((view as TestNode).props.onLayout as (e: unknown) => void)({
				nativeEvent: { layout: { width: 320 } },
			}),
		);
		check(tree.root);
		expect(
			tree.root.findAll((n) => "delayLongPress" in n.props)[0]?.props
				.accessibilityActions,
		).toEqual([
			{ name: "open", label: "Rename" },
			{ name: "export", label: "Export expenses (CSV), Off while protected" },
		]);
	});
});

describe("Android", () => {
	const check = (root: TestNode) => {
		const [open, locked] = of(root, "DropdownMenuItem");
		expect(open?.props.enabled).toBe(true);
		expect(open && strings(open)).toEqual(["Rename"]);
		expect(locked?.props.enabled).toBe(false);
		expect(locked && strings(locked)).toEqual([
			"Export expenses (CSV)",
			"Off while protected",
		]);
	};
	it("shows the reason in a menu", async () => {
		check((await mount(<AndroidMenu items={items} label="More" />)).root);
	});
	it("says the reason in a row's actions", async () => {
		const tree = await mount(
			<AndroidRowMenu items={items}>{null}</AndroidRowMenu>,
		);
		expect(
			tree.root.findAll((n) => "delayLongPress" in n.props)[0]?.props
				.accessibilityActions,
		).toContainEqual({
			name: "export",
			label: "Export expenses (CSV), Off while protected",
		});
	});
});
