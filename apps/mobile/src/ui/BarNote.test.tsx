import type { ReactElement } from "react";
import {
	AccessibilityInfo,
	Platform,
	ScrollView,
	StyleSheet,
} from "react-native";
import { act, mount, type TestNode, type Tree } from "../../test/harness";
import { ComposerFrame } from "../features/entry/ComposerFrame";
import { KeypadForm } from "../features/write/KeypadForm";
import { SheetBody } from "../features/write/parts";
import { WriteFrame } from "../features/write/WriteFrame";
import { TEST_IDS } from "../lib/testIds";
import { BarNote } from "./BarNote";
import { Button } from "./Button";
import { Sheet } from "./Sheet";
import { Text } from "./Text";

// A save that got no answer said so at the end of the scrolled content, below
// the fold: whoever pressed Assign saw nothing happen. What the press came to
// stands directly above the button now, outside what scrolls, in every frame
// that owns a button bar.
jest.mock("@expo/ui", () => {
	const React = require("react");
	return {
		BottomSheet: ({ isPresented, children }: Record<string, unknown>) =>
			isPresented ? React.createElement("NativeSheet", {}, children) : null,
		RNHostView: ({ children }: Record<string, unknown>) => children,
	};
});
jest.mock("@expo/ui/swift-ui", () => {
	const React = require("react");
	const through = ({ children }: Record<string, unknown>) => children;
	return {
		Host: through,
		BottomSheet: ({ isPresented, children }: Record<string, unknown>) =>
			isPresented ? React.createElement("NativeSheet", {}, children) : null,
		Group: through,
		RNHostView: through,
	};
});
jest.mock("@/ui/SheetFrame", () => {
	const { Platform } = require("react-native");
	const ios = jest.requireActual("@/ui/SheetFrame.ios");
	const android = jest.requireActual("@/ui/SheetFrame.android");
	return {
		SheetFrame: (props: Record<string, unknown>) =>
			(Platform.OS === "ios" ? ios : android).SheetFrame(props),
	};
});
jest.mock("@/ui/Button", () => require("../../test/native").buttonMock);
jest.mock("@/ui/Menu", () => require("../../test/native").menuMock);

const SAID = "Couldn't tell if this was saved.";
const SAVE = "Save it";
const CONTENT = "The last line of the form";
const nothing = () => undefined;
const add = {
	onPress: nothing,
	label: SAVE,
	description: SAVE,
	folded: SAVE,
	off: false,
	busy: false,
};
const keypad = {
	text: "5",
	currency: "ARS",
	kind: "money" as const,
	onChange: nothing,
};
const content = <Text>{CONTENT}</Text>;

/** Every frame that owns a button bar, given the same content and the same words. */
const FRAMES: { name: string; of: (note: string | null) => ReactElement }[] = [
	{
		name: "a sheet with a footer",
		of: (note) => (
			<Sheet
				detents={["large"]}
				footer={<Button label={SAVE} onPress={nothing} />}
				note={note}
				onClose={nothing}
				title="Title"
				visible
			>
				<SheetBody>{content}</SheetBody>
			</Sheet>
		),
	},
	{
		name: "a sheet that fits its content",
		of: (note) => (
			<Sheet
				footer={<Button label={SAVE} onPress={nothing} />}
				note={note}
				onClose={nothing}
				title="Title"
				visible
			>
				{content}
			</Sheet>
		),
	},
	{
		name: "a form that pins its action in the sheet",
		of: (note) => (
			<Sheet detents={["medium"]} onClose={nothing} title="Title" visible>
				<SheetBody>
					<WriteFrame
						busy={false}
						changes={null}
						failed={false}
						note={note}
						onSubmit={nothing}
						ready
						submitLabel={SAVE}
					>
						{content}
					</WriteFrame>
				</SheetBody>
			</Sheet>
		),
	},
	{
		name: "the keypad form",
		of: (note) => (
			<KeypadForm
				add={add}
				amount={null}
				keypad={keypad}
				keypadOpen
				note={note}
				typing={false}
			>
				{content}
			</KeypadForm>
		),
	},
	{
		name: "the composer",
		of: (note) => (
			<ComposerFrame
				add={add}
				amount={null}
				changedLabel="Changed"
				header={null}
				keypad={keypad}
				keypadOpen={false}
				note={note}
				onPageChange={nothing}
				onScrollDrag={nothing}
				page={0}
				panels={[<Text key="one">{CONTENT}</Text>]}
				preview={null}
				summary={[]}
				tabs={[{ key: "one", label: "One", icon: "ListChecks" }]}
				tabsLabel="Details"
				title={null}
				typing={false}
			/>
		),
	},
];

type Placed = TestNode & { parent: Placed | null };
const ancestors = (node: TestNode) => {
	const found: TestNode[] = [];
	for (let up = (node as Placed).parent; up; up = up.parent) found.push(up);
	return found;
};
/** Where each thing comes in reading order. */
const orderOf = (tree: Tree) => tree.root.findAll(() => true);
const noteOf = (tree: Tree) =>
	tree.root.findAll(
		(n) => n.type === ScrollView && n.props.testID === TEST_IDS.sheet.note,
	);
const first = (tree: Tree, match: (n: TestNode) => boolean) => {
	const at = orderOf(tree).findIndex(match);
	if (at < 0) throw new Error("not on screen");
	return at;
};

const os = Platform.OS;
let spoken: jest.SpyInstance;
beforeEach(() => {
	spoken = jest
		.spyOn(AccessibilityInfo, "announceForAccessibilityWithOptions")
		.mockImplementation(nothing);
});
afterEach(() => {
	Platform.OS = os;
	spoken.mockRestore();
});

describe.each(["ios", "android"] as const)("on %s", (platform) => {
	beforeEach(() => {
		Platform.OS = platform;
	});
	it.each(FRAMES)(
		"$name says it above its button, outside what scrolls",
		async ({ of }) => {
			const tree = await mount(of(SAID));
			const [note, ...more] = noteOf(tree);
			if (!note) throw new Error("no note");
			// Counted, not compared: a node prints its whole tree.
			expect(more).toHaveLength(0);
			expect(ancestors(note).some((n) => n.type === ScrollView)).toBe(false);
			const at = orderOf(tree).indexOf(note);
			expect(at).toBeGreaterThan(
				first(tree, (n) => n.children.includes(CONTENT)),
			);
			expect(at).toBeLessThan(
				first(tree, (n) => n.props.accessibilityLabel === SAVE),
			);
		},
	);
	it.each(FRAMES)(
		"$name says nothing when there is nothing to say",
		async ({ of }) => {
			expect(noteOf(await mount(of(null)))).toHaveLength(0);
			expect(spoken).not.toHaveBeenCalled();
		},
	);
});

it.each(["danger", undefined] as const)(
	"a sheet says it in %s, attention unless it names a tone",
	async (tone) => {
		const tree = await mount(
			<Sheet
				note={SAID}
				noteTone={tone}
				onClose={nothing}
				title="Title"
				visible
			>
				{content}
			</Sheet>,
		);
		const said = noteOf(tree)[0]?.findAll((n) => n.type === Text)[0];
		expect(said?.props.tone).toBe(tone ?? "attention");
	},
);

it("takes a third of the sheet at most and scrolls the rest, never squeezed away", async () => {
	const [note] = noteOf(await mount(<BarNote text={SAID} />));
	const style = StyleSheet.flatten(note?.props.style as never);
	expect(style).toEqual({ flexGrow: 0, flexShrink: 0, maxHeight: "33%" });
});

it("is read out once when it appears, and again when it says something else", async () => {
	const { IntlProvider } = require("use-intl");
	const of = (text: string | null) => (
		<IntlProvider locale="en">
			<BarNote text={text} />
		</IntlProvider>
	);
	const { create } = require("react-test-renderer");
	let tree!: { update(ui: ReactElement): void; unmount(): void };
	await act(async () => {
		tree = create(of(null));
	});
	expect(spoken).not.toHaveBeenCalled();
	for (const text of [SAID, SAID, null, "Couldn't save"])
		await act(async () => tree.update(of(text)));
	expect(spoken.mock.calls).toEqual([
		[SAID, { queue: true }],
		["Couldn't save", { queue: true }],
	]);
	act(() => tree.unmount());
});
