import "./harness";
import { type ReactNode, useState } from "react";
import {
	Dimensions,
	Platform,
	Pressable,
	StyleSheet,
	TextInput,
} from "react-native";
import HomeScreen from "../app/(tabs)/home/index";
import { act, mount, press, type Tree, type } from "./harness";

// Home stacks its two parts and sets them side by side where there is room. An
// iPad that is turned (or a window that is resized) goes from one to the other
// while somebody types the new name of a category in Couldn't sync: what is
// typed, and which parts are open, stay.

jest.mock("expo-router", () => ({ router: { push: () => undefined } }));
jest.mock("@/data/useDeviceEngine", () => ({ useDeviceReads: () => null }));
jest.mock("@/features/account/AccountTopBar", () => ({
	AccountTopBar: () => null,
}));
jest.mock("@/features/activity/ActivityRow", () => ({
	ActivityRow: () => null,
}));
jest.mock("@/features/activity/useHomeRowOps", () => ({
	useHomeRowOps: () => ({ ops: {}, sheet: null }),
}));
jest.mock("@/features/activity/usePending", () => ({
	usePendingRows: () => [],
}));
jest.mock("@/features/currencies/ConverterSheet", () => ({
	ConverterSheet: () => null,
}));
// Each keeps its state the way the real one does (`typed`, `expanded`).
jest.mock("@/features/entry/SyncIssues", () => ({
	SyncIssues: () => <MockSyncIssues />,
}));
jest.mock("@/features/home/NeedsYou", () => ({
	NeedsYou: () => <MockNeeds />,
}));
jest.mock("@/features/home/Glance", () => ({ Glance: () => null }));
jest.mock("@/features/notifications/useUnreadCount", () => ({
	useUnreadNotifications: () => 0,
}));
jest.mock("@/features/read/PartialNote", () => ({ PartialNote: () => null }));
jest.mock("@/features/read/useCachedRead", () => {
	const data = {
		glance: { today: "2026-12-26" },
		recent: { items: [] },
		needs: {},
	};
	const read = {
		state: { status: "ready", refreshing: false, staleSince: null, data },
		reload: async () => {},
	};
	return { useCachedRead: () => read };
});
jest.mock("@/features/read/useReloadOnEntryChange", () => ({
	useReloadOnEntryChange: () => undefined,
}));
jest.mock("@/lib/converter-pref", () => ({ useShowConverter: () => false }));
jest.mock("@/ui/Screen", () => ({
	Screen: ({ children }: { children: ReactNode }) => children,
}));

function MockSyncIssues() {
	const [typed, setTyped] = useState("");
	return (
		<TextInput
			accessibilityLabel="New name"
			onChangeText={setTyped}
			value={typed}
		/>
	);
}
function MockNeeds() {
	const [open, setOpen] = useState(false);
	return (
		<Pressable
			accessibilityLabel={open ? "Show fewer" : "Show more"}
			onPress={() => setOpen(true)}
		/>
	);
}

const turnTo = (width: number, height: number) =>
	act(async () => {
		const now = Dimensions.get("window");
		Dimensions.set({
			window: { ...now, width, height },
			screen: { ...now, width, height },
		});
	});
const labeled = (tree: Tree, label: string) =>
	tree.root.findAll((n) => n.props.accessibilityLabel === label)[0];

/** The styles of what holds `label`, up to the screen. */
function stylesAround(tree: Tree, label: string) {
	type Up = { parent: Up | null; props: Record<string, unknown> };
	const found: Record<string, unknown>[] = [];
	for (
		let up = labeled(tree, label) as unknown as Up | null;
		up;
		up = up.parent
	)
		found.push(StyleSheet.flatten(up.props.style as never) ?? {});
	return found;
}

let isPad: jest.SpyInstance;
beforeEach(() => {
	isPad = jest
		.spyOn(Platform as unknown as { isPad: boolean }, "isPad", "get")
		.mockReturnValue(true);
});
afterEach(() => isPad.mockRestore());

it("keeps a name that is being typed, and an open list, when the iPad is turned", async () => {
	await turnTo(820, 1180);
	const tree = await mount(<HomeScreen />);
	type(tree, "New name", "Mascotas");
	press(tree, "Show more");
	for (const [width, height] of [
		[1180, 820],
		[820, 1180],
	] as const) {
		await turnTo(width, height);
		expect(labeled(tree, "New name")?.props.value).toBe("Mascotas");
		expect(labeled(tree, "Show fewer")).toBeDefined();
	}
});

// Yoga keeps the height it measured for a part in the stack as its basis in the
// row, for a part that has one (`flex`): a part has half the width instead.
it.each(["New name", "Show more"])(
	"gives the part with %s half the width side by side, and no basis",
	async (label) => {
		await turnTo(820, 1180);
		const tree = await mount(<HomeScreen />);
		const widths = () => stylesAround(tree, label).map((style) => style.width);
		expect(widths()).not.toContain("50%");
		await turnTo(1180, 820);
		expect(widths()).toContain("50%");
		for (const style of stylesAround(tree, label)) {
			expect(style).not.toHaveProperty("flex");
			expect(style).not.toHaveProperty("flexBasis");
		}
	},
);
