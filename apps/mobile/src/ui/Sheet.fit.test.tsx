import type { ReactElement } from "react";
import { Platform, ScrollView, StyleSheet, Text } from "react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { AffordSheet } from "@/features/budget/AffordSheet";
import { EnvelopeSheet } from "@/features/budget/EnvelopeSheet";
import type { BudgetEnvelope, BudgetMonth } from "@/features/budget/source";
import { MoneyCell } from "@/features/currencies/MoneyCell";
import type { Account, CurrencyInfo } from "@/features/wealth/source";
import { UpdateBalanceSheet } from "@/features/wealth/UpdateBalanceSheet";
import { MoneyKeypad } from "./MoneyKeypad";
import { PickerSheet } from "./PickerSheet";
import { Sheet, type SheetDetent } from "./Sheet";
import { TextField } from "./TextField";

// Build 15 clipped every sheet whose content was sized from a guess at its
// detent: a medium sheet was given a large body, and a long list grew past
// the sheet. The system centers content taller than the sheet, so Update
// balance showed only its keypad, and the envelope overview, Afford and the
// picker lost their header (Settle up its Method and Date). Each sheet here
// renders at medium and at large, on iOS and on Android, and must keep its
// title, its key fields and its footer, with the footer outside the scroll.
const renderer = require("react-test-renderer");
const { act, create } = renderer;

interface Node {
	type: unknown;
	props: Record<string, unknown>;
	parent: Node | null;
	children: (Node | string)[];
	findAll(match: (node: Node) => boolean): Node[];
}
interface Tree {
	root: Node;
	unmount(): void;
}

const mockDetents: { current: SheetDetent[] } = { current: ["medium"] };

jest.mock("@/theme", () => ({
	useTheme: () => require("@retrospend/tokens/theme").light,
}));
jest.mock("@expo/ui", () => {
	const React = require("react");
	return {
		BottomSheet: ({ isPresented, children }: Record<string, unknown>) =>
			isPresented ? React.createElement("NativeSheet", {}, children) : null,
		RNHostView: ({ matchContents, children }: Record<string, unknown>) =>
			React.createElement("RNHost", { matchContents }, children),
	};
});
jest.mock("@expo/ui/swift-ui", () => {
	const React = require("react");
	return {
		Host: ({ children }: Record<string, unknown>) => children,
		BottomSheet: ({ isPresented, children }: Record<string, unknown>) =>
			isPresented ? React.createElement("NativeSheet", {}, children) : null,
		Group: ({ modifiers, children }: Record<string, unknown>) =>
			React.createElement("SwiftGroup", { modifiers }, children),
		RNHostView: ({ matchContents, children }: Record<string, unknown>) =>
			React.createElement("RNHost", { matchContents }, children),
	};
});
// The platform frame of the platform under test.
jest.mock("@/ui/SheetFrame", () => {
	const { Platform } = require("react-native");
	const ios = jest.requireActual("@/ui/SheetFrame.ios");
	const android = jest.requireActual("@/ui/SheetFrame.android");
	return {
		SheetFrame: (props: Record<string, unknown>) =>
			(Platform.OS === "ios" ? ios : android).SheetFrame(props),
	};
});
// The real sheet, resting at the detents the case names.
jest.mock("@/ui/Sheet", () => {
	const React = require("react");
	const actual = jest.requireActual("@/ui/Sheet");
	return {
		...actual,
		Sheet: (props: Record<string, unknown>) =>
			React.createElement(actual.Sheet, {
				...props,
				detents: mockDetents.current,
			}),
	};
});
jest.mock("@/ui/Button", () => {
	const { Pressable } = require("react-native");
	return {
		Button: ({ label, onPress }: Record<string, unknown>) => (
			<Pressable
				accessibilityLabel={label as string}
				onPress={onPress as () => void}
			/>
		),
	};
});
jest.mock("@/ui/Menu", () => {
	const { Pressable } = require("react-native");
	return {
		Menu: ({ label }: Record<string, unknown>) => (
			<Pressable
				accessibilityLabel={label as string}
				onPress={() => undefined}
			/>
		),
	};
});
jest.mock("@/ui/Segmented", () => ({ Segmented: () => null }));
jest.mock("@/ui/Toast", () => ({
	useToast: () => ({ show: jest.fn(), dismiss: jest.fn() }),
}));
jest.mock("@/auth/session", () => ({ useSession: () => ({ api: undefined }) }));
jest.mock("@/lib/intl", () => ({ useFormatLocale: () => "en-US" }));
jest.mock("use-intl", () => {
	const { loadMessages } = require("@/lib/i18n");
	const messages = loadMessages("en");
	const lookup = (ns: string | undefined, key: string) =>
		(ns ? `${ns}.${key}` : key)
			.split(".")
			// biome-ignore lint/suspicious/noExplicitAny: a walk over the JSON tree
			.reduce((node: any, part: string) => node?.[part], messages);
	return {
		useTranslations: (ns?: string) => {
			const t = (key: string, values: Record<string, unknown> = {}) =>
				String(lookup(ns, key) ?? key).replace(/\{(\w+)\}/g, (_, name) =>
					String(values[name]),
				);
			t.has = (key: string) => lookup(ns, key) !== undefined;
			return t;
		},
		useFormatter: () => ({
			number: (n: number) => String(n),
			dateTime: () => "Oct 12",
		}),
	};
});
const ars = (minor: number) => ({ minor, currency: "ARS" });

const envelopes = [
	"Cafe",
	"Food delivery",
	"Groceries",
	"Health",
	"Rent",
	"Restaurants",
	"Subscriptions",
	"Transport",
	"Everything else",
].map(
	(name, i) =>
		({
			id: `e-${i}`,
			name,
			icon: null,
			kind: "SPENDING",
			groupId: null,
			assigned: ars(100_000),
			spent: ars(120_000),
			left: ars(-20_000),
			spentBasis: 12_000,
			status: "OVERSPENT",
			target: null,
			leftThisWeek: null,
		}) as unknown as BudgetEnvelope,
);

const month = {
	book: { currency: "ARS", style: "LIMITS", defaultEnvelopeId: "e-0" },
	month: { key: 202610, state: "OPEN" },
	toAssign: { poolName: "TO_ASSIGN", amount: ars(0) },
	groups: [{ id: "g", name: "Everyday", envelopes }],
} as unknown as BudgetMonth;

const account = {
	id: "acct-galicia",
	name: "Galicia (ARS)",
	type: "CASH",
	balance: ars(184_000_000),
	updatedAt: "2026-10-12T12:00:00.000Z",
	rateType: null,
} as unknown as Account;

const noop = () => undefined;

const METRICS = {
	frame: { x: 0, y: 0, width: 402, height: 874 },
	insets: { top: 62, left: 0, right: 0, bottom: 34 },
};

interface Case {
	name: string;
	title: string;
	/** Text or spoken labels that must be in the sheet. */
	fields: string[];
	/** The footer's buttons, pinned under the body; none for a read-only sheet. */
	footer: string[];
	render: () => ReactElement;
}

const CASES: Case[] = [
	{
		name: "Update balance",
		title: "Update balance",
		// The account and the figure are the head; the keypad and its Update
		// balance key are the foot. Both stay outside the scrolling middle.
		fields: [],
		footer: ["Update balance", "1", "0"],
		render: () => (
			<UpdateBalanceSheet
				account={account}
				catalog={[] as CurrencyInfo[]}
				home="ARS"
				onClose={noop}
				onDone={noop}
				visible
			/>
		),
	},
	{
		name: "Envelope overview",
		title: "Cafe",
		fields: ["Limit", "Spent", "Left"],
		footer: [],
		render: () => (
			<EnvelopeSheet
				data={month}
				envelope={envelopes[0] ?? null}
				kind="open"
				month={202610}
				onClose={noop}
				onDone={noop}
				startMode="overview"
			/>
		),
	},
	{
		name: "Afford",
		title: "Can I afford it?",
		fields: ["Which envelope?", "Any envelope"],
		footer: [],
		render: () => (
			<AffordSheet data={month} onClose={noop} onMove={noop} visible />
		),
	},
	{
		name: "Envelope picker",
		title: "Envelope",
		fields: ["Everyday", "Cafe", "Everything else"],
		footer: [],
		render: () => (
			<PickerSheet
				clear="Clear"
				empty="Nothing found"
				find="Find"
				groups={[
					{
						key: "g",
						heading: "Everyday",
						rows: envelopes.map((e) => ({
							id: e.id,
							label: e.name,
							lead: null,
							selected: false,
						})),
					},
				]}
				onClose={noop}
				onSelect={noop}
				title="Envelope"
				visible
			/>
		),
	},
];

function textOf(node: Node): string {
	return node.children
		.map((c) => (typeof c === "string" ? c : textOf(c)))
		.join("");
}

function has(tree: Tree, what: string): boolean {
	return (
		tree.root.findAll(
			(n) =>
				n.props.accessibilityLabel === what ||
				(n.type === Text && textOf(n) === what),
		).length > 0
	);
}

function inside(node: Node, ancestor: Node): boolean {
	for (let p = node.parent; p; p = p.parent) if (p === ancestor) return true;
	return false;
}

function styleOf(node: Node) {
	return StyleSheet.flatten(node.props.style as never) ?? {};
}

/** The scrolling body: the outermost scroll view in the sheet. */
function bodyOf(tree: Tree): Node {
	const scrolls = tree.root.findAll((n) => n.type === ScrollView);
	const body = scrolls.find((s) => !scrolls.some((o) => inside(s, o)));
	if (!body) throw new Error("no scrolling body");
	return body;
}

function mount(c: Case, detents: SheetDetent[]): Tree {
	mockDetents.current = detents;
	let tree!: Tree;
	act(() => {
		tree = create(
			<SafeAreaProvider initialMetrics={METRICS}>
				{c.render()}
			</SafeAreaProvider>,
		);
	});
	return tree;
}

function checkContent(tree: Tree, c: Case) {
	expect(has(tree, c.title)).toBe(true);
	const body = bodyOf(tree);
	for (const field of c.fields) {
		const found = tree.root.findAll(
			(n) =>
				(n.props.accessibilityLabel === field ||
					(n.type === Text && textOf(n) === field)) &&
				inside(n, body),
		);
		expect([field, found.length > 0]).toEqual([field, true]);
	}
	for (const label of c.footer) {
		const button = tree.root.findAll(
			(n) =>
				n.props.accessibilityLabel === label &&
				typeof n.props.onPress === "function",
		);
		expect([label, button.length]).toEqual([label, 1]);
		expect(inside(button[0] as Node, body)).toBe(false);
	}
}

const DETENTS: { at: string; detents: SheetDetent[] }[] = [
	{ at: "medium", detents: ["medium"] },
	{ at: "large", detents: ["large"] },
	{ at: "medium, pulled up to large", detents: ["medium", "large"] },
];
const window = () => require("react-native").Dimensions.get("window").height;

/** The text scale of the window; the jest default (2) is a big text size. */
function setFontScale(fontScale: number) {
	const { Dimensions } = require("react-native");
	const now = Dimensions.get("window");
	Dimensions.set({
		window: { ...now, fontScale },
		screen: { ...now, fontScale },
	});
}

/** The window's width: the jest default (750) is a tablet on Android. */
const PHONE = 400;
const DEFAULT_WIDTH = require("react-native").Dimensions.get("window").width;
function setWidth(width: number) {
	const { Dimensions } = require("react-native");
	const now = Dimensions.get("window");
	Dimensions.set({
		window: { ...now, width },
		screen: { ...now, width },
	});
}

describe.each(CASES)("$name", (c) => {
	const os = Platform.OS;
	beforeEach(() => setFontScale(1));
	afterEach(() => {
		Platform.OS = os;
		setWidth(DEFAULT_WIDTH);
	});

	it.each(DETENTS)(
		"sizes the iOS sheet to $at and keeps its header, fields and footer",
		({ detents }) => {
			Platform.OS = "ios";
			const tree = mount(c, detents);
			checkContent(tree, c);
			// The content takes whatever room the sheet gives it: the host fills
			// the sheet and nothing down to the body claims a height worked out
			// from the window, which is not the room a sheet inside the Settings
			// card has.
			const host = tree.root.findAll((n) => n.type === "RNHost")[0] as Node;
			expect(host.props.matchContents).toBe(false);
			const group = tree.root.findAll((n) => n.type === "SwiftGroup")[0];
			expect(JSON.stringify(group?.props.modifiers)).toContain("topLeading");
			const body = bodyOf(tree);
			for (let n = body.parent; n && n !== host; n = n.parent) {
				const style = styleOf(n);
				expect(style.height).toBeUndefined();
				expect(style.maxHeight).toBeUndefined();
				if (n.type === "View" && style.position !== "absolute")
					expect(style.flex).toBe(1);
			}
			expect(styleOf(body.parent as Node).flex ?? 1).toBe(1);
			act(() => tree.unmount());
		},
	);

	it.each(DETENTS)(
		"gives the Android body the sheet's room at $at, keyboard included",
		({ detents }) => {
			Platform.OS = "android";
			setWidth(PHONE);
			const tree = mount(c, detents);
			checkContent(tree, c);
			// The host fills the sheet, which Compose shrinks for the keyboard,
			// and nothing under it claims a height worked out from the window.
			// A sheet that only rests at half gets half a window to lay out in.
			const host = tree.root.findAll((n) => n.type === "RNHost")[0] as Node;
			expect(host.props.matchContents).toBe(false);
			const heights: number[] = [];
			const body = bodyOf(tree);
			for (let n = body.parent; n && n !== host; n = n.parent) {
				const style = styleOf(n);
				expect(style.maxHeight).toBeUndefined();
				if (typeof style.height === "number") heights.push(style.height);
			}
			// Not the detents asked for: a keypad in the body holds it at large.
			const sheet = tree.root.findAll((n) => n.type === "NativeSheet")[0];
			const points = sheet?.parent?.props.snapPoints as string[];
			const half = !points.includes("full");
			expect(heights.length > 0).toBe(half);
			for (const height of heights) expect(height).toBeLessThan(window() / 2);
			act(() => tree.unmount());
		},
	);
});

// At a big text size every sheet with detents rests at large: the body gets
// the whole window and scrolls above the pinned footer.
describe("big text", () => {
	const os = Platform.OS;
	afterEach(() => {
		Platform.OS = os;
		setFontScale(1);
	});
	const detentsOf = (fontScale: number, detents: SheetDetent[]) => {
		setFontScale(fontScale);
		Platform.OS = "ios";
		mockDetents.current = detents;
		let tree!: Tree;
		act(() => {
			tree = create(
				<SafeAreaProvider initialMetrics={METRICS}>
					<Sheet onClose={noop} title="Month starts on day" visible>
						<Text>Body</Text>
					</Sheet>
				</SafeAreaProvider>,
			);
		});
		const group = tree.root.findAll((n) => n.type === "SwiftGroup")[0];
		const modifiers = group?.props.modifiers as { $type: string }[];
		const set = modifiers.find((m) => m.$type === "presentationDetents");
		act(() => tree.unmount());
		return JSON.stringify(set);
	};

	it("keeps medium at the default size", () => {
		expect(detentsOf(1, ["medium"])).toContain("medium");
	});

	it("rests a medium sheet at large when the text is big", () => {
		const set = detentsOf(2, ["medium", "large"]);
		expect(set).toContain("large");
		expect(set).not.toContain("medium");
		expect(detentsOf(2, ["medium"])).not.toContain("medium");
	});
});

// A sheet that fits its content has no detents, so at a big text size its
// content can outgrow the window and could not scroll. Its body scrolls above
// the pinned footer; at the default size nothing changes.
describe("sheet without detents", () => {
	const os = Platform.OS;
	afterEach(() => {
		Platform.OS = os;
		setFontScale(1);
	});
	const mountPlain = (fontScale: number, platform: "ios" | "android") => {
		setFontScale(fontScale);
		Platform.OS = platform;
		mockDetents.current = undefined as never;
		let tree!: Tree;
		act(() => {
			tree = create(
				<SafeAreaProvider initialMetrics={METRICS}>
					<Sheet
						footer={<Text>Save</Text>}
						onClose={noop}
						title="Month starts on day"
						visible
					>
						<Text>Body</Text>
					</Sheet>
				</SafeAreaProvider>,
			);
		});
		return tree;
	};

	it.each(["ios", "android"] as const)(
		"does not scroll at the default size on %s",
		(platform) => {
			const tree = mountPlain(1, platform);
			expect(tree.root.findAll((n) => n.type === ScrollView)).toHaveLength(0);
			act(() => tree.unmount());
		},
	);

	it("scrolls the body above the footer at a big size on iOS", () => {
		const tree = mountPlain(2, "ios");
		const body = bodyOf(tree);
		expect(styleOf(body).flex).toBe(1);
		const footer = tree.root.findAll(
			(n) => n.type === Text && textOf(n) === "Save",
		);
		expect(footer).toHaveLength(1);
		expect(inside(footer[0] as Node, body)).toBe(false);
		const text = tree.root.findAll(
			(n) => n.type === Text && textOf(n) === "Body",
		);
		expect(inside(text[0] as Node, body)).toBe(true);
		act(() => tree.unmount());
	});

	it("fills the sheet at large at a big size on Android", () => {
		setWidth(PHONE);
		const tree = mountPlain(2, "android");
		expect(styleOf(bodyOf(tree)).flex).toBe(1);
		const host = tree.root.findAll((n) => n.type === "RNHost")[0] as Node;
		expect(host.props.matchContents).toBe(false);
		act(() => tree.unmount());
		setWidth(DEFAULT_WIDTH);
	});
});

// The composer's cards are the surface color; on a surface sheet they did not
// read as cards. A grouped sheet takes the page color under them.
describe("grouped sheet", () => {
	const { color } = require("@retrospend/tokens/theme").light;
	const backgroundOf = (grouped: boolean) => {
		Platform.OS = "ios";
		mockDetents.current = ["large"];
		let tree!: Tree;
		act(() => {
			tree = create(
				<SafeAreaProvider initialMetrics={METRICS}>
					<Sheet grouped={grouped} onClose={noop} title="Expense" visible>
						<Text>Card</Text>
					</Sheet>
				</SafeAreaProvider>,
			);
		});
		const group = tree.root.findAll((n) => n.type === "SwiftGroup")[0];
		const modifiers = group?.props.modifiers as { $type: string }[];
		const paint = modifiers.find((m) => m.$type === "presentationBackground");
		act(() => tree.unmount());
		return JSON.stringify(paint);
	};

	it("paints the page color under the cards, and the surface otherwise", () => {
		expect(backgroundOf(true)).toContain(color.bg);
		expect(backgroundOf(false)).toContain(color.surface);
	});
});

// Change limit opened at half the window and cut the keypad's last row.
describe("a sheet with a keypad", () => {
	const os = Platform.OS;
	afterEach(() => {
		Platform.OS = os;
	});

	const resting = (body: ReactElement) => {
		setFontScale(1);
		Platform.OS = "ios";
		const tree = mount(
			{
				render: () => (
					<Sheet onClose={noop} title="Limit" visible>
						{body}
					</Sheet>
				),
			} as unknown as Case,
			["medium", "large"],
		);
		const group = tree.root.findAll((n) => n.type === "SwiftGroup")[0];
		const modifiers = group?.props.modifiers as { $type: string }[];
		const set = modifiers.find((m) => m.$type === "presentationDetents");
		act(() => tree.unmount());
		return JSON.stringify(set);
	};

	it("rests at large, and only then", () => {
		const keypad = <MoneyKeypad currency="ARS" draft="" onDraftChange={noop} />;
		expect(resting(keypad)).not.toContain("medium");
		expect(resting(keypad)).toContain("large");
		expect(resting(<Text>Facts</Text>)).toContain("medium");
	});
});

// A half sheet on Android stays where it is under the keyboard.
describe("an Android sheet with a text field", () => {
	const os = Platform.OS;
	afterEach(() => {
		Platform.OS = os;
		setWidth(DEFAULT_WIDTH);
	});

	const snap = (body: ReactElement) => {
		setFontScale(1);
		Platform.OS = "android";
		setWidth(PHONE);
		const tree = mount(
			{
				render: () => (
					<Sheet onClose={noop} title="Add person" visible>
						{body}
					</Sheet>
				),
			} as unknown as Case,
			["medium"],
		);
		const sheet = tree.root.findAll((n) => n.type === "NativeSheet")[0];
		const points = sheet?.parent?.props.snapPoints;
		act(() => tree.unmount());
		return points;
	};

	it("opens at full height, where the keyboard can take its room", () => {
		const field = <TextField label="Name" onChangeText={noop} value="" />;
		expect(snap(field)).toEqual(["full"]);
		expect(snap(<Text>Facts</Text>)).toEqual(["half"]);
	});

	// The currency sheets type into a field of their own.
	it("does the same for a money cell, unless it only shows", () => {
		const cell = (readOnly: boolean) => (
			<MoneyCell
				currency="ARS"
				label="Amount"
				onChange={noop}
				readOnly={readOnly}
				value=""
			/>
		);
		expect(snap(cell(false))).toEqual(["full"]);
		expect(snap(cell(true))).toEqual(["half"]);
	});
});

// Half of a two-height Android sheet is the top of the large one: the footer
// was below the screen with nothing to say so.
describe("an Android sheet with a main action", () => {
	const os = Platform.OS;
	afterEach(() => {
		Platform.OS = os;
		setWidth(DEFAULT_WIDTH);
	});

	const snap = (footer: ReactElement | undefined) => {
		setFontScale(1);
		Platform.OS = "android";
		setWidth(PHONE);
		const tree = mount(
			{
				render: () => (
					<Sheet footer={footer} onClose={noop} title="Cover" visible>
						<Text>Field</Text>
					</Sheet>
				),
			} as unknown as Case,
			["medium", "large"],
		);
		const sheet = tree.root.findAll((n) => n.type === "NativeSheet")[0];
		const points = sheet?.parent?.props.snapPoints;
		act(() => tree.unmount());
		return points;
	};

	it("opens where the action shows", () => {
		expect(snap(<Text>Save</Text>)).toEqual(["full"]);
		expect(snap(undefined)).toEqual(["half", "full"]);
	});
});

// Back closed the whole sheet where the sheet's own Back goes one step back.
describe("Android's Back on a sheet with a way back", () => {
	const os = Platform.OS;
	afterEach(() => {
		Platform.OS = os;
		setWidth(DEFAULT_WIDTH);
	});

	const dismiss = (back: (() => void) | undefined, close: () => void) => {
		setFontScale(1);
		Platform.OS = "android";
		setWidth(PHONE);
		const tree = mount(
			{
				render: () => (
					<Sheet onClose={close} systemBack={back} title="Key" visible>
						<Text>Key</Text>
					</Sheet>
				),
			} as unknown as Case,
			["large"],
		);
		const sheet = () =>
			tree.root.findAll((n) => n.type === "NativeSheet")[0]?.parent;
		const dismissed = sheet()?.props.onDismiss as () => void;
		act(() => dismissed());
		// Still up where it only went back.
		expect(sheet()).toBeDefined();
		act(() => tree.unmount());
	};

	it("goes back, and closes only where there is no way back", () => {
		const back = jest.fn();
		const close = jest.fn();
		dismiss(back, close);
		expect(back).toHaveBeenCalledTimes(1);
		expect(close).not.toHaveBeenCalled();
		dismiss(undefined, close);
		expect(close).toHaveBeenCalledTimes(1);
	});

	it("in the wide dialog, puts the keyboard away before anything", () => {
		setFontScale(1);
		Platform.OS = "android";
		const { Modal, TextInput } = require("react-native");
		const back = jest.fn();
		const blur = jest.fn();
		const focused = jest
			.spyOn(TextInput.State, "currentlyFocusedInput")
			.mockReturnValue({ blur });
		const tree = mount(
			{
				render: () => (
					<Sheet onClose={noop} systemBack={back} title="Key" visible>
						<Text>Key</Text>
					</Sheet>
				),
			} as unknown as Case,
			["large"],
		);
		const press = () => {
			const request = tree.root.findAll((n) => n.type === Modal)[0]?.props
				.onRequestClose as () => void;
			act(() => request());
		};
		press();
		expect(blur).toHaveBeenCalledTimes(1);
		expect(back).not.toHaveBeenCalled();
		focused.mockReturnValue(null);
		press();
		expect(back).toHaveBeenCalledTimes(1);
		focused.mockRestore();
		act(() => tree.unmount());
	});
});

// The system sizes the content, keyboard included, only while the content has
// no height of its own to push back with: a long body in the flow grew the
// sheet past its edge and lost the footer (Change limit).
describe("an iOS sheet's content", () => {
	const os = Platform.OS;
	beforeEach(() => {
		setFontScale(1);
		Platform.OS = "ios";
	});
	afterEach(() => {
		Platform.OS = os;
	});

	it("is out of the flow, and leaves the keyboard to the system", () => {
		const tree = mount(
			{
				render: () => (
					<Sheet onClose={noop} title="Form" visible>
						<Text>Field</Text>
					</Sheet>
				),
			} as unknown as Case,
			["large"],
		);
		const host = tree.root.findAll((n) => n.type === "RNHost")[0] as Node;
		const views = host.findAll((n) => n.type === "View");
		expect(styleOf(views[0] as Node)).toEqual({ flex: 1 });
		expect(styleOf(views[1] as Node)).toMatchObject({
			position: "absolute",
			top: 0,
			bottom: 0,
		});
		const group = tree.root.findAll((n) => n.type === "SwiftGroup")[0];
		expect(JSON.stringify(group?.props.modifiers)).not.toContain("keyboard");
		act(() => tree.unmount());
	});
});

describe("a sheet's footer", () => {
	it("stacks buttons that do not fit one row instead of running off", () => {
		const tree = mount(
			{
				render: () => (
					<Sheet
						footer={<Text>Hier eingeschaltet lassen</Text>}
						onClose={noop}
						title="Form"
						visible
					>
						<Text>Field</Text>
					</Sheet>
				),
			} as unknown as Case,
			["large"],
		);
		const footer = tree.root.findAll(
			(n) =>
				styleOf(n).borderTopWidth !== undefined &&
				styleOf(n).flexDirection === "row",
		)[0] as Node;
		expect(styleOf(footer).flexWrap).toBe("wrap");
		act(() => tree.unmount());
	});
});
