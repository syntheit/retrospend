import { BackHandler, Keyboard, Platform, Text } from "react-native";
import { sheetsOpen } from "./openSheets";
import { Sheet } from "./Sheet";

// A locked sheet (a job that must not be cut off is running) cannot be
// dismissed: iOS turns off the swipe down and ignores the system's presented
// change, the close item is not drawn, and Android takes the back press and
// ignores the frame's dismissal. Unlocked, every one of those still closes it.
const renderer = require("react-test-renderer");
const { act, create } = renderer;

const mockFrame = {
	onIsPresentedChange: undefined as undefined | ((presented: boolean) => void),
	onDismiss: undefined as undefined | (() => void),
	/** iOS's own word that the sheet has left. */
	dismissed: undefined as undefined | (() => void),
	modifiers: [] as unknown[],
	/** `isPresented` as the native sheet was handed it, render by render. */
	presented: [] as boolean[],
	/** How many times the Android sheet was mounted (a new key mounts it anew). */
	mounts: 0,
	dismissOn: undefined as undefined | { back?: boolean; outside?: boolean },
};

jest.mock("@/theme", () => ({
	useTheme: () => require("@retrospend/tokens/theme").light,
}));
jest.mock("react-native-safe-area-context", () => ({
	useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock("@/layout/useLayoutClass", () => ({
	useLayoutClass: () => ({ tablet: false }),
}));
jest.mock("@/ui/Glyph", () => ({ Glyph: () => null }));
jest.mock("@/ui/Button", () => ({ Button: () => null }));
jest.mock("@/ui/Menu", () => ({ Menu: () => null }));
jest.mock("use-intl", () => ({
	useTranslations: () => (key: string) => key,
}));
jest.mock("@expo/ui/swift-ui/modifiers", () => ({
	frame: () => ({ id: "frame" }),
	padding: () => ({ id: "padding" }),
	presentationBackground: () => ({ id: "background" }),
	presentationDetents: () => ({ id: "detents" }),
	presentationDragIndicator: () => ({ id: "indicator" }),
	interactiveDismissDisabled: (isDisabled = true) => ({
		id: "interactiveDismissDisabled",
		isDisabled,
	}),
	ignoreSafeArea: (params: object) => ({ id: "ignoreSafeArea", ...params }),
}));
jest.mock("@expo/ui/swift-ui", () => ({
	Host: ({ children }: { children: unknown }) => children,
	RNHostView: ({ children }: { children: unknown }) => children,
	Group: ({
		modifiers,
		children,
	}: {
		modifiers: unknown[];
		children: unknown;
	}) => {
		mockFrame.modifiers = modifiers;
		return children;
	},
	BottomSheet: ({
		isPresented,
		onIsPresentedChange,
		onDismiss,
		children,
	}: {
		onDismiss?: () => void;
		isPresented: boolean;
		onIsPresentedChange: (p: boolean) => void;
		children: unknown;
	}) => {
		mockFrame.onIsPresentedChange = onIsPresentedChange;
		mockFrame.dismissed = onDismiss;
		mockFrame.presented.push(isPresented);
		return isPresented ? children : null;
	},
}));
jest.mock("@expo/ui", () => {
	const React = require("react");
	return {
		RNHostView: ({ children }: { children: unknown }) => children,
		BottomSheet: (props: {
			isPresented: boolean;
			onDismiss?: () => void;
			shouldDismissOnBackPress?: boolean;
			shouldDismissOnClickOutside?: boolean;
			children: unknown;
		}) => {
			mockFrame.onDismiss = props.onDismiss;
			mockFrame.dismissOn = {
				back: props.shouldDismissOnBackPress,
				outside: props.shouldDismissOnClickOutside,
			};
			mockFrame.presented.push(props.isPresented);
			React.useEffect(() => {
				mockFrame.mounts += 1;
			}, []);
			return props.isPresented ? props.children : null;
		},
	};
});
jest.mock("@/ui/SheetFrame", () => {
	const { Platform: P } = require("react-native");
	const ios = jest.requireActual("@/ui/SheetFrame.ios");
	const android = jest.requireActual("@/ui/SheetFrame.android");
	return {
		SheetFrame: (props: Record<string, unknown>) =>
			(P.OS === "ios" ? ios : android).SheetFrame(props),
	};
});

const onClose = jest.fn();
const mount = (locked: boolean, holdsSwipe = false) => {
	let tree:
		| { root: { findAll(m: (n: any) => boolean): any[] }; unmount(): void }
		| undefined;
	act(() => {
		tree = create(
			<Sheet
				detents={["large"]}
				holdsSwipe={holdsSwipe}
				locked={locked}
				onClose={onClose}
				title="T"
				visible
			>
				<Text>body</Text>
			</Sheet>,
		);
	});
	return tree as NonNullable<typeof tree>;
};
const closeItem = (tree: ReturnType<typeof mount>) =>
	tree.root.findAll((n) => n.props.accessibilityLabel === "close");
const original = Platform.OS;

beforeEach(() => {
	onClose.mockReset();
	mockFrame.onIsPresentedChange = undefined;
	mockFrame.onDismiss = undefined;
	mockFrame.modifiers = [];
	mockFrame.presented = [];
	mockFrame.mounts = 0;
	mockFrame.dismissOn = undefined;
});
afterEach(() => {
	Platform.OS = original;
});

describe("Sheet locked, on iOS", () => {
	beforeEach(() => {
		Platform.OS = "ios";
	});

	it("turns the swipe down off, ignores the system's dismissal and draws no close item", () => {
		const tree = mount(true);
		expect(mockFrame.modifiers).toContainEqual({
			id: "interactiveDismissDisabled",
			isDisabled: true,
		});
		act(() => mockFrame.onIsPresentedChange?.(false));
		expect(onClose).not.toHaveBeenCalled();
		expect(closeItem(tree)).toHaveLength(0);
		// The system took it down anyway: it is handed "not presented" and then
		// "presented" again, so the sheet is never left visible with nothing on screen.
		expect(mockFrame.presented.slice(-3)).toEqual([true, false, true]);
	});

	it("unlocked, the swipe, the system's dismissal and the close item all close it", () => {
		const tree = mount(false);
		expect(mockFrame.modifiers).toContainEqual({
			id: "interactiveDismissDisabled",
			isDisabled: false,
		});
		act(() => mockFrame.onIsPresentedChange?.(false));
		expect(onClose).toHaveBeenCalledTimes(1);
		// Closing is the caller's: the frame does not present it again.
		expect(mockFrame.presented.every(Boolean)).toBe(true);
		expect(closeItem(tree).length).toBeGreaterThan(0);
	});
});

describe("Sheet that asks before it closes, on iOS", () => {
	beforeEach(() => {
		Platform.OS = "ios";
	});

	it("turns the swipe off, and its X still asks", () => {
		const tree = mount(false, true);
		expect(mockFrame.modifiers).toContainEqual({
			id: "interactiveDismissDisabled",
			isDisabled: true,
		});
		const [x] = closeItem(tree).filter((n) => n.props.onPress);
		act(() => x.props.onPress());
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it("keeps its list of modifiers while that changes: with one more, SwiftUI builds the content anew and the X is dead", () => {
		const lists = [
			[false, false],
			[false, true],
			[true, false],
		].map(([locked, holds]) => {
			mount(locked as boolean, holds);
			return mockFrame.modifiers.map((m) => (m as { id: string }).id);
		});
		expect(lists[1]).toEqual(lists[0]);
		expect(lists[2]).toEqual(lists[0]);
	});
});

describe("Sheet locked, on Android", () => {
	beforeEach(() => {
		Platform.OS = "android";
	});

	it("takes the back press and ignores the frame's dismissal", () => {
		const presses: (() => boolean)[] = [];
		const spy = jest
			.spyOn(BackHandler, "addEventListener")
			.mockImplementation((_e, handler) => {
				presses.push(handler as () => boolean);
				return { remove: () => undefined };
			});
		mount(true);
		expect(presses).toHaveLength(1);
		// true: the press is consumed, so the sheet is not closed by it.
		expect(presses[0]?.()).toBe(true);
		// Back and a tap on the scrim do not dismiss it (the system does not ask).
		expect(mockFrame.dismissOn).toEqual({ back: false, outside: false });
		// The frame's own dismissal (a swipe on the M3 sheet) closes nothing, and
		// the sheet is mounted again so it never stays "visible" with nothing shown.
		expect(mockFrame.mounts).toBe(1);
		act(() => mockFrame.onDismiss?.());
		expect(onClose).not.toHaveBeenCalled();
		expect(mockFrame.mounts).toBe(2);
		spy.mockRestore();
	});

	it("unlocked, takes no back press and the frame's dismissal closes it", () => {
		const spy = jest.spyOn(BackHandler, "addEventListener");
		mount(false);
		expect(spy).not.toHaveBeenCalled();
		expect(mockFrame.dismissOn).toEqual({ back: true, outside: true });
		act(() => mockFrame.onDismiss?.());
		expect(onClose).toHaveBeenCalledTimes(1);
		expect(mockFrame.mounts).toBe(1);
		spy.mockRestore();
	});
});

// What must not open over a sheet (the question about protection) counts them.
it("counts a sheet while it is up, and only then", async () => {
	const at = (visible: boolean) => (
		<Sheet onClose={() => undefined} visible={visible}>
			<Text>body</Text>
		</Sheet>
	);
	// Sheets of the tests above stay mounted.
	const before = sheetsOpen();
	let tree!: { update(e: unknown): void; unmount(): void };
	await act(async () => {
		tree = create(at(false));
	});
	expect(sheetsOpen()).toBe(before);
	await act(async () => tree.update(at(true)));
	expect(sheetsOpen()).toBe(before + 1);
	await act(async () => tree.update(at(false)));
	expect(sheetsOpen()).toBe(before);
	await act(async () => tree.update(at(true)));
	await act(async () => tree.unmount());
	expect(sheetsOpen()).toBe(before);
});

// SwiftUI can go on keeping the room of a keyboard that is gone (an iPad
// turned after one in portrait), which left the footer mid-card.
it("ignores the keyboard's room on iPad while no keyboard is up", async () => {
	Platform.OS = "ios";
	const heard: Record<string, () => void> = {};
	const listen = jest.spyOn(Keyboard, "addListener").mockImplementation(((
		name: string,
		run: () => void,
	) => {
		heard[name] = run;
		return { remove: () => undefined };
	}) as never);
	const ignored = () =>
		(mockFrame.modifiers as { id: string }[]).filter(
			(m) => m.id === "ignoreSafeArea",
		);
	const open = () =>
		act(async () => {
			create(
				<Sheet detents={["large"]} onClose={() => undefined} visible>
					<Text>body</Text>
				</Sheet>,
			);
		});
	const pad = jest
		.spyOn(Platform as unknown as { isPad: boolean }, "isPad", "get")
		.mockReturnValue(true);
	const keyboardRoom = { id: "ignoreSafeArea", regions: "keyboard" };
	await open();
	expect(ignored()).toEqual([{ ...keyboardRoom, edges: "bottom" }]);
	// While it is up the system makes the room, and the modifier stays in place.
	await act(async () => heard.keyboardWillShow?.());
	expect(ignored()).toEqual([{ ...keyboardRoom, edges: "top" }]);
	await act(async () => heard.keyboardWillHide?.());
	expect(ignored()).toEqual([{ ...keyboardRoom, edges: "bottom" }]);

	pad.mockReturnValue(false);
	await open();
	expect(ignored()).toEqual([]);
	pad.mockRestore();
	listen.mockRestore();
});

it("passes on the system's word that the sheet has left", async () => {
	Platform.OS = "ios";
	const left = jest.fn();
	await act(async () => {
		create(
			<Sheet onClose={() => undefined} onDismissed={left} visible={false}>
				<Text>body</Text>
			</Sheet>,
		);
	});
	act(() => mockFrame.dismissed?.());
	expect(left).toHaveBeenCalledTimes(1);
});
