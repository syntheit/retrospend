import { EnableFailure } from "@retrospend/crypto/client";
import vectors from "@retrospend/crypto/vectors/keys.vectors.json";
import { AppState, Keyboard, ScrollView } from "react-native";
import { accountScope } from "@/data/scope";
import {
	type ProtectionLifecycle,
	ProtectionLifecycleContext,
} from "@/protection/lifecycle-context";
import {
	act,
	flush,
	mount,
	type TestNode,
	type Tree,
	type as typeInto,
	words,
	world,
} from "../../../../test/harness";
import { protectionRun, type RunHost } from "./run";
import { TurnOnSheet } from "./TurnOnSheet";
import type { ProtectionStatus } from "./useProtectionStatus";

// Turning protection on, from what happens to On in one sheet: the recovery key
// first, the new password last, and one button that changes the password and
// goes on with the run. The making, the sending and the read-back are the
// callbacks' (client-enable-flow.test.ts, auth/enable.test.ts); how a run ends
// in words is run-sheet.test.tsx. These tests go the way a person goes.
const mockCover = jest.fn();
jest.mock("@/protection/app-cover", () => ({
	holdCover: (...given: unknown[]) => {
		mockCover(...given);
		return () => undefined;
	},
	quietKeyboard: () => undefined,
	behindAnother: (open: () => Promise<unknown>) => open(),
}));
jest.mock("@/crypto/native", () => ({ getPrimitives: jest.fn() }));
jest.mock("@/lib/secure-store", () => ({
	secureStore: {
		getItemAsync: async () => null,
		setItemAsync: async () => undefined,
	},
}));
jest.mock("@/features/feedback/runtime", () => ({
	getErrorLog: () => ({ keepStop: async () => undefined }),
}));
jest.mock("@/features/feedback/FeedbackProvider", () => ({
	useFeedback: () => ({ open: jest.fn() }),
}));
jest.mock("@/ui/Glyph", () => ({ Glyph: () => null }));
jest.mock("@/ui/LoadingIndicator", () => ({ LoadingIndicator: () => null }));
jest.mock("@/ui/Button", () => require("../../../../test/native").buttonMock);
interface Frame {
	title: string;
	onClose: () => void;
	systemBack?: () => void;
	locked?: boolean;
	holdsSwipe?: boolean;
	note?: string | null;
}
let mockFrame: Frame;
jest.mock("@/ui/Sheet", () => {
	const { sheetMock } = require("../../../../test/native");
	return {
		...sheetMock,
		Sheet: (props: Frame) => {
			mockFrame = props;
			return sheetMock.Sheet(props);
		},
	};
});
type AlertButton = { text: string; onPress?: () => void };
let mockAsked: { title: string; body?: string; buttons: AlertButton[] } | null;
jest.mock("@/ui/alert", () => ({
	showAlert: (title: string, body: string, buttons: AlertButton[]) => {
		mockAsked = { title, body, buttons };
	},
}));
const mockUnlock = jest.fn();
const mockProved = jest.fn();
jest.mock("@/protection/key-holder", () => ({
	keyHolderFor: () => ({
		unlock: mockUnlock,
		proved: mockProved,
		adopt: jest.fn(),
	}),
}));
jest.mock("@/protection/made-keys", () => ({
	rememberMadeSet: jest.fn(async () => undefined),
	noteSetup: jest.fn(async () => undefined),
}));
const mockFactory = jest.fn();
const mockInTheWay = jest.fn();
const mockMake = jest.fn();
const mockSaveKeys = jest.fn();
jest.mock("@/auth/enable", () => ({
	phoneEnableCallbacks: (input: unknown) => {
		mockFactory(input);
		return { makeKeys: mockMake, save: mockSaveKeys };
	},
	whatIsInTheWay: (...a: unknown[]) => mockInTheWay(...a),
}));
const mockCopy = jest.fn();
const mockSaveFile = jest.fn();
jest.mock("./recoveryKeyActions", () => ({
	copyRecoveryKey: (...a: unknown[]) => mockCopy(...a),
	saveRecoveryKeyFile: (...a: unknown[]) => mockSaveFile(...a),
}));

// A vector whose nine groups are all different, so a wrong group is never
// accidentally another group's twin.
const KEYS = vectors.recoveryKeys
	.map((k) => k.text)
	.filter((text) => new Set(text.split("-")).size === 9);
const GROUPS = (KEYS[0] as string).split("-");
const OLD = "my old password";
const NEW = "Battery staple 2b";

/** Every draft handed out, so a test can say whose wipe ran. */
let drafts: ReturnType<typeof makeDraft>[];
const draftOf = (keyText?: string) => {
	const draft = makeDraft(keyText);
	drafts.push(draft);
	return draft;
};
function makeDraft(keyText = KEYS[0] as string) {
	let isWiped = false;
	const draft = {
		keyText,
		wipe: jest.fn(() => {
			isWiped = true;
		}),
		mayBeStored: jest.fn(() => false),
		hasLeft: jest.fn(() => false),
		prove: jest.fn(() => !isWiped),
		forgetSecrets: jest.fn(),
	};
	return draft;
}

const turnOn = jest.fn();
const unsettled = jest.fn();
const lifecycle = { turnOn, unsettled } as unknown as ProtectionLifecycle;
const reload = jest.fn(async () => undefined);
const onMakeKey = jest.fn();
let accounts = 0;
let scope: string;
let appState: (next: string) => void;

beforeEach(() => {
	for (const fn of [
		mockUnlock,
		mockProved,
		mockFactory,
		mockCopy,
		mockSaveFile,
		onMakeKey,
		reload,
		mockCover,
	])
		fn.mockReset();
	drafts = [];
	mockAsked = null;
	mockMake.mockReset().mockImplementation(async () => draftOf());
	mockSaveKeys.mockReset().mockResolvedValue(undefined);
	mockInTheWay.mockReset().mockResolvedValue(null);
	unsettled.mockReset().mockResolvedValue(null);
	turnOn.mockReset().mockResolvedValue({ ok: true });
	jest
		.spyOn(AppState, "addEventListener")
		.mockImplementation((_event, listener) => {
			appState = listener as never;
			return { remove: () => undefined } as never;
		});
	world.me = {
		...world.me,
		id: `me${++accounts}`,
		email: "ana@example.com",
		twoFactorEnabled: false,
	} as never;
	scope = accountScope("https://example.test", world.me.id);
	protectionRun.keepOnly(scope);
	setServer(true);
});

const setServer = (sendsEmail?: boolean) => {
	world.api = {
		protection: {},
		platform: {
			me: async () => ({ id: world.me.id, protection: "OFF" }),
			serverInfo: async () => ({ features: { sendsEmail } }),
		},
	} as never;
};
const element = (status: ProtectionStatus, host: RunHost) => (
	<ProtectionLifecycleContext.Provider value={lifecycle}>
		<TurnOnSheet
			host={host}
			onMakeKey={onMakeKey}
			// Always the first candidate, so Back's "new groups" is visible.
			random={() => 0}
			read={{ status, isRead: true, reload, keyMadeAt: undefined }}
		/>
	</ProtectionLifecycleContext.Provider>
);
async function open(status: ProtectionStatus = "none") {
	protectionRun.show(scope, "on", "security");
	const tree = await mount(element(status, "security"));
	await flush();
	return tree;
}
const button = (tree: Tree, label: string) => {
	const named = (key: string) =>
		tree.root.findAll((n) => n.props[key] === label && "onPress" in n.props)[0];
	// A button's own pressable, which has no onPress while it is disabled.
	return named("accessibilityLabel") ?? named("label");
};
const isOff = (tree: Tree, label: string) =>
	button(tree, label)?.props.onPress === undefined;
const press = async (tree: Tree, label: string) => {
	const onPress = button(tree, label)?.props.onPress as
		| (() => void)
		| undefined;
	if (!onPress) throw new Error(`nothing to press: ${label}`);
	// Not awaited: a job that is still pending must not hang the press.
	await act(async () => onPress());
	await flush();
};
const answer = async (label: string) => {
	const chosen = mockAsked?.buttons.find((b) => b.text === label);
	if (!chosen) throw new Error(`no answer ${label}`);
	mockAsked = null;
	await act(async () => chosen.onPress?.());
	await flush();
};
const at = () => mockFrame.title;
async function toCheck(tree: Tree) {
	await press(tree, "Continue");
	await press(tree, "I saved it");
}
async function toPassword(tree: Tree) {
	await toCheck(tree);
	// random() is 0 and no pair came before: groups 1 and 2.
	typeInto(tree, "Group 1", GROUPS[0] as string);
	typeInto(tree, "Group 2", GROUPS[1] as string);
	await press(tree, "Continue");
}
function fill(tree: Tree, over: { next?: string; again?: string } = {}) {
	typeInto(tree, "Current password", OLD);
	typeInto(tree, "New password", over.next ?? NEW);
	typeInto(tree, "New password again", over.again ?? over.next ?? NEW);
}
async function toTurnOn(tree: Tree) {
	await toPassword(tree);
	fill(tree);
	await press(tree, "Turn on");
}
const refuse = (code: string, detail?: string) =>
	mockSaveKeys.mockRejectedValueOnce(new EnableFailure(code as never, detail));

describe("the way in", () => {
	it("goes from what happens to On in six screens and one button, and changes nothing before it", async () => {
		const tree = await open();
		expect(at()).toBe("Turn on Advanced protection");
		for (const line of [
			"The server can no longer read",
			"The server can still read",
			"The website shows nothing",
			"Some features stop",
			"You save a recovery key and choose a new password",
			"You can turn it off again",
		])
			expect(words(tree)).toContain(line);
		expect(words(tree)).not.toContain("sends no email");
		await press(tree, "Continue");
		expect(at()).toBe("Save your recovery key");
		expect(words(tree)).toContain("If you forget your password, this key");
		for (const group of GROUPS) expect(words(tree)).toContain(group);
		await press(tree, "I saved it");
		expect(at()).toBe("Check your key");
		typeInto(tree, "Group 1", GROUPS[0] as string);
		typeInto(tree, "Group 2", GROUPS[1] as string);
		await press(tree, "Continue");
		expect(at()).toBe("Choose a new password");
		fill(tree);
		expect(mockSaveKeys).not.toHaveBeenCalled();
		expect(turnOn).not.toHaveBeenCalled();
		await press(tree, "Turn on");
		expect(mockSaveKeys).toHaveBeenCalledWith(drafts[0], {
			next: NEW,
			current: OLD,
			code: null,
		});
		expect(turnOn).toHaveBeenCalledTimes(1);
		expect(mockUnlock).not.toHaveBeenCalled();
		expect(at()).toBe("Advanced protection is on");
		expect(words(tree)).toContain("Your new password is in use");
		expect(words(tree)).toContain("If you lose the phone, you may need it.");
		await press(tree, "Done");
		expect(protectionRun.get(scope)).toBeNull();
		expect(drafts[0]?.wipe).toHaveBeenCalled();
	});

	it("does not start the turn-on when the keys were not saved and read back", async () => {
		const tree = await open();
		refuse("failed");
		await toTurnOn(tree);
		expect(turnOn).not.toHaveBeenCalled();
		expect(at()).toBe("Choose a new password");
		expect(words(tree)).toContain("Couldn't finish. Try again.");
	});

	it("covers the app from the moment it opens, before any key is made", async () => {
		await open();
		expect(mockCover).toHaveBeenCalled();
		expect(mockMake).not.toHaveBeenCalled();
	});

	it("shows on its own screen alone", async () => {
		protectionRun.show(scope, "on", "security");
		const page = await mount(element("none", "page"));
		expect(words(page)).toBe("");
	});

	it("lists what stops and what goes on aside, and every way out leads back", async () => {
		const tree = await open();
		for (const leave of [
			() => press(tree, "Back"),
			() => act(async () => mockFrame.onClose()),
			() => act(async () => mockFrame.systemBack?.()),
		]) {
			await press(tree, "See which");
			expect(at()).toBe("Off while protected");
			expect(words(tree)).toContain("Webhooks");
			expect(words(tree)).toContain("Made on this phone");
			await leave();
			expect(at()).toBe("Turn on Advanced protection");
		}
		expect(mockAsked).toBeNull();
	});

	it("says that a set there is stops working, before and after", async () => {
		const tree = await open("foreign");
		expect(words(tree)).toContain("Your current recovery key stops working");
		const input = () => mockFactory.mock.lastCall?.[0];
		await toTurnOn(tree);
		expect(input().replaces()).toBe(true);
		expect(words(tree)).toContain("Your old recovery key no longer works");
	});

	it.each([
		[true, "If you forget your password, this key opens your data", true],
		[false, "this key can't bring you back yet", false],
		[undefined, "This key opens your data. Keep it somewhere safe.", false],
	])(
		"a server that says it sends email: %s. Promises of the key only what holds",
		async (sends, promise, helps) => {
			setServer(sends);
			const tree = await open();
			expect(words(tree).includes("sends no email")).toBe(sends === false);
			await press(tree, "Continue");
			expect(words(tree)).toContain(promise);
			await press(tree, "Back");
			await toTurnOn(tree);
			expect(words(tree).includes("If you lose the phone")).toBe(helps);
		},
	);
});

describe("what is in the way", () => {
	it("is said on the first screen, which then only closes", async () => {
		mockInTheWay.mockResolvedValue("import_waiting");
		const tree = await open();
		expect(words(tree)).toContain("Finish or discard the import");
		expect(button(tree, "Continue")).toBeUndefined();
		await press(tree, "Close");
		expect(protectionRun.get(scope)).toBeNull();
	});

	it("is said again at the last button, with nothing changed", async () => {
		const tree = await open();
		refuse("blocked", "shared_budget");
		await toTurnOn(tree);
		expect(words(tree)).toContain(
			"A budget you share with someone can't be protected yet. Nothing has changed.",
		);
	});

	it("makes and sends no keys while an earlier turn-on may still land, or nobody can tell", async () => {
		const tree = await open();
		unsettled.mockRejectedValue(new Error("Nobody can tell"));
		await press(tree, "Continue");
		expect(mockMake).not.toHaveBeenCalled();
		expect(protectionRun.get(scope)).toBeNull();

		unsettled.mockResolvedValue(null);
		await act(async () => void protectionRun.show(scope, "on", "security"));
		await flush();
		await toPassword(tree);
		fill(tree);
		unsettled.mockResolvedValue("on");
		await press(tree, "Turn on");
		expect(mockSaveKeys).not.toHaveBeenCalled();
		expect(turnOn).not.toHaveBeenCalled();
		expect(protectionRun.get(scope)).toBeNull();
		expect(drafts[0]?.wipe).toHaveBeenCalled();
	});
});

describe("the recovery key", () => {
	it("copies it and saves its file, and says so in the sheet", async () => {
		mockCopy.mockResolvedValue(undefined);
		mockSaveFile.mockResolvedValue(true);
		const tree = await open();
		await press(tree, "Continue");
		await press(tree, "Copy");
		expect(mockCopy).toHaveBeenCalledWith(KEYS[0]);
		expect(world.sheetToast.show).toHaveBeenLastCalledWith({
			message: "Copied",
		});
		await press(tree, "Save to Files");
		expect(mockSaveFile.mock.lastCall?.[1]).toEqual({
			keyText: KEYS[0],
			account: "ana@example.com",
			made: expect.any(Date),
		});
		mockCopy.mockRejectedValue(new Error("system text"));
		await press(tree, "Copy");
		expect(words(tree)).toContain("Couldn't finish. Try again.");
	});

	it("P36: takes only the groups that were shown, asks for others after Back, and keeps the key", async () => {
		const tree = await open();
		await toCheck(tree);
		expect(isOff(tree, "Continue")).toBe(true);
		typeInto(tree, "Group 1", GROUPS[0] as string);
		typeInto(tree, "Group 2", GROUPS[2] as string);
		await press(tree, "Continue");
		expect(words(tree)).toContain("Does not match");
		expect(at()).toBe("Check your key");
		await press(tree, "Back");
		await press(tree, "I saved it");
		expect(words(tree)).toContain("Type group 1 and group 3.");
		// Back to the start and on again: the same key, made once.
		await press(tree, "Back");
		await press(tree, "Back");
		await press(tree, "Continue");
		expect(words(tree)).toContain(GROUPS[0]);
		expect(mockMake).toHaveBeenCalledTimes(1);
		expect(drafts[0]?.wipe).not.toHaveBeenCalled();
	});
});

describe("the password", () => {
	it("waits for every rule, two alike and the current one", async () => {
		const tree = await open();
		await toPassword(tree);
		expect(words(tree)).toContain("Use one you have never used in Retrospend.");
		expect(isOff(tree, "Turn on")).toBe(true);
		fill(tree, { next: "Abcdefghij123" });
		expect(isOff(tree, "Turn on")).toBe(true);
		fill(tree, { again: "Battery staple 2c" });
		expect(words(tree)).toContain("The new passwords don't match");
		expect(isOff(tree, "Turn on")).toBe(true);
		fill(tree);
		typeInto(tree, "Current password", "");
		expect(isOff(tree, "Turn on")).toBe(true);
		typeInto(tree, "Current password", OLD);
		expect(isOff(tree, "Turn on")).toBe(false);
	});

	it("asks for the whole code too when two-factor is on", async () => {
		Object.assign(world.me, { twoFactorEnabled: true });
		const tree = await open();
		await toPassword(tree);
		fill(tree);
		typeInto(tree, "Authentication code", "12345");
		expect(isOff(tree, "Turn on")).toBe(true);
		typeInto(tree, "Authentication code", "123456");
		await press(tree, "Turn on");
		expect(mockSaveKeys.mock.lastCall?.[1]).toMatchObject({ code: "123456" });
	});

	it.each([
		["wrongPassword", "Wrong password"],
		["samePassword", "Choose a password that is not your current one."],
	])(
		"says %s at its field and keeps the key and what was typed",
		async (code, says) => {
			const tree = await open();
			refuse(code);
			await toTurnOn(tree);
			expect(words(tree)).toContain(says);
			expect(drafts[0]?.wipe).not.toHaveBeenCalled();
			typeInto(tree, "Current password", "another try");
			expect(words(tree)).not.toContain(says);
			await press(tree, "Turn on");
			expect(mockSaveKeys.mock.lastCall?.[1]).toMatchObject({
				current: "another try",
				next: NEW,
			});
			expect(mockMake).toHaveBeenCalledTimes(1);
		},
	);

	it.each([
		["unreachable", false, "Can't reach the server. Nothing has changed."],
		[
			"unreachable",
			true,
			"Can't reach the server. Your password may have changed.",
		],
		["triesSpent", false, "Try again in an hour. Nothing has changed."],
		[
			"triesSpent",
			true,
			"Try again in an hour. Your password may have changed.",
		],
	])(
		"%s, with a send that may have landed: %s. Says what that leaves open",
		async (code, mayBeStored, says) => {
			const tree = await open();
			refuse(code);
			await toPassword(tree);
			fill(tree);
			drafts[0]?.mayBeStored.mockReturnValue(mayBeStored);
			await press(tree, "Turn on");
			expect(words(tree)).toContain(says);
		},
	);

	it("shows the notice, and no way to the web, for an account that has not moved", async () => {
		const tree = await open();
		refuse("notMoved");
		await toTurnOn(tree);
		expect(words(tree)).toContain("Don't enter your password on the web");
	});

	it.each(["notOffered", "checkFailed", "deviceRecordNotSaved"])(
		"ends on %s, with only Close and no question",
		async (code) => {
			const tree = await open();
			refuse(code);
			await toTurnOn(tree);
			expect(button(tree, "Turn on")).toBeUndefined();
			await press(tree, "Close");
			expect(mockAsked).toBeNull();
			expect(protectionRun.get(scope)).toBeNull();
		},
	);

	it("stays once it was sent; another one takes new keys, and that is asked first", async () => {
		const tree = await open();
		refuse("wrongCode");
		await toPassword(tree);
		fill(tree);
		drafts[0]?.hasLeft.mockReturnValue(true);
		await press(tree, "Turn on");
		const isLocked = (label: string) =>
			tree.root.findAll(
				(n) => n.props.accessibilityLabel === label && "editable" in n.props,
			)[0]?.props.editable === false;
		expect(isLocked("New password")).toBe(true);
		expect(isLocked("New password again")).toBe(true);
		expect(isLocked("Current password")).toBe(false);
		mockMake.mockImplementation(async () => draftOf(KEYS[1]));
		await press(tree, "Choose another password");
		expect(mockAsked?.body).toBe(
			"You get a new recovery key. The one you saved won't work.",
		);
		await answer("Choose another password");
		expect(at()).toBe("Save your recovery key");
		expect(words(tree)).toContain((KEYS[1] as string).split("-")[0]);
		expect(drafts[0]?.wipe).toHaveBeenCalled();
	});

	it("offers no other one while the server may have taken the first", async () => {
		const tree = await open();
		refuse("unreachable");
		await toPassword(tree);
		fill(tree);
		drafts[0]?.hasLeft.mockReturnValue(true);
		drafts[0]?.mayBeStored.mockReturnValue(true);
		await press(tree, "Turn on");
		expect(button(tree, "Choose another password")).toBeUndefined();
	});

	it("the button says Try again as long as the line above it does", async () => {
		const tree = await open();
		refuse("unreachable");
		await toPassword(tree);
		fill(tree);
		drafts[0]?.mayBeStored.mockReturnValue(true);
		await press(tree, "Turn on");
		expect(mockFrame.note).toContain("Try again to find out");
		expect(button(tree, "Turn on")).toBeUndefined();
		refuse("wrongPassword");
		await press(tree, "Try again");
		expect(mockSaveKeys).toHaveBeenCalledTimes(2);
		// Said at its field now, and there is something to type.
		expect(button(tree, "Turn on")).toBeDefined();
	});

	it("keeps the callbacks that made the draft, though signing in brought another address", async () => {
		const tree = await open();
		refuse("wrongCode");
		await toTurnOn(tree);
		await act(async () => {
			world.me = { ...world.me, email: "ana@new.example" } as never;
			protectionRun.settle();
		});
		await press(tree, "Turn on");
		expect(mockFactory).toHaveBeenCalledTimes(1);
		expect(mockSaveKeys.mock.lastCall?.[0]).toBe(drafts[0]);
	});

	it("brings the field that is typed in into sight, once more when the keyboard is up", async () => {
		const up: (() => void)[] = [];
		jest.spyOn(Keyboard, "addListener").mockImplementation((event, run) => {
			if (event === "keyboardDidShow") up.push(run as () => void);
			return { remove: () => undefined } as never;
		});
		const scrollTo = jest.fn();
		const tree = await open();
		await toPassword(tree);
		const [scroll] = tree.root.findAll((n) => n.type === (ScrollView as never));
		const props = scroll?.props as undefined | { ref?: { current: unknown } };
		if (props?.ref) props.ref.current = { scrollTo };
		const holds = (n: TestNode) =>
			n.findAll((m) => m.props.accessibilityLabel === "New password again")
				.length > 0;
		const call = (prop: string, on: TestNode | undefined, given?: unknown) => {
			const run = on?.props[prop] as undefined | ((given: unknown) => void);
			if (!run) throw new Error(`no ${prop}`);
			act(() => run(given));
		};
		const [box] = tree.root.findAll(
			(n) => "onLayout" in n.props && typeof n.type === "string" && holds(n),
		);
		call("onLayout", box, { nativeEvent: { layout: { y: 240 } } });
		const [input] = tree.root.findAll(
			(n) =>
				n.props.accessibilityLabel === "New password again" &&
				"onFocus" in n.props,
		);
		call("onFocus", input);
		expect(scrollTo).toHaveBeenLastCalledWith({ y: 240 });
		act(() => {
			for (const run of up) run();
		});
		expect(scrollTo).toHaveBeenCalledTimes(2);
		jest.mocked(Keyboard.addListener).mockRestore();
	});
});

describe("closing halfway", () => {
	it("asks nothing before there is a key", async () => {
		await open();
		expect(mockFrame.holdsSwipe).toBe(false);
		await act(async () => mockFrame.onClose());
		expect(mockAsked).toBeNull();
		expect(protectionRun.get(scope)).toBeNull();
	});

	it.each([
		["shown", "Nothing has changed."],
		["written down", "Nothing has changed. The key you saved won't work."],
		[
			"sent, with no answer",
			"Your password may have changed. Keep both passwords and the key.",
		],
	])(
		"asks once the key was %s, also from the first screen, and Stop drops it",
		async (how, says) => {
			const tree = await open();
			await press(tree, "Continue");
			if (how !== "shown") {
				await press(tree, "I saved it");
				await press(tree, "Back");
			}
			if (how.startsWith("sent")) drafts[0]?.mayBeStored.mockReturnValue(true);
			await press(tree, "Back");
			expect(mockFrame.holdsSwipe).toBe(true);
			// The X, and Android's Back, swipe and tap beside the sheet.
			for (const leave of [mockFrame.onClose, mockFrame.systemBack]) {
				mockAsked = null;
				await act(async () => leave?.());
				expect(mockAsked).toMatchObject({ title: "Stop here?", body: says });
				expect(drafts[0]?.wipe).not.toHaveBeenCalled();
			}
			await answer("Keep going");
			expect(protectionRun.get(scope)).not.toBeNull();
			await press(tree, "Cancel");
			await answer("Stop");
			expect(drafts[0]?.wipe).toHaveBeenCalledTimes(1);
			expect(protectionRun.get(scope)).toBeNull();
		},
	);

	it("cannot be done while the keys are sent, and what arrives late lands nowhere", async () => {
		let finish = () => {};
		mockSaveKeys.mockReturnValue(
			new Promise<void>((done) => {
				finish = done;
			}),
		);
		const tree = await open();
		await toTurnOn(tree);
		expect(mockFrame.locked).toBe(true);
		await act(async () => mockFrame.onClose());
		expect(protectionRun.get(scope)).not.toBeNull();
		// The session ends under it.
		await act(async () => protectionRun.keepOnly(null));
		await act(async () => finish());
		await flush();
		expect(turnOn).not.toHaveBeenCalled();
		expect(drafts[0]?.wipe).toHaveBeenCalled();
	});

	it("leaves nothing for the next opening", async () => {
		const tree = await open();
		await toPassword(tree);
		fill(tree);
		await press(tree, "Back");
		await act(async () => mockFrame.onClose());
		await answer("Stop");
		await act(async () => void protectionRun.show(scope, "on", "security"));
		await flush();
		expect(at()).toBe("Turn on Advanced protection");
		await toPassword(tree);
		expect(mockMake).toHaveBeenCalledTimes(2);
		expect(isOff(tree, "Turn on")).toBe(true);
	});
});

describe("after a turn-on that did not go through", () => {
	async function stopped() {
		turnOn.mockResolvedValueOnce({ ok: false, reason: "changed" });
		const tree = await open();
		await toTurnOn(tree);
		return tree;
	}

	it("says both that protection is off and that the password is the new one", async () => {
		const tree = await stopped();
		expect(at()).toBe("Protection is off");
		expect(words(tree)).toContain("Your data changed while this ran.");
		expect(words(tree)).toContain("Your data is as it was");
		expect(words(tree)).toContain("Your new password is already in use");
	});

	it("tries again without a question while the sheet is open", async () => {
		const tree = await stopped();
		await press(tree, "Try again");
		expect(drafts[0]?.prove).toHaveBeenCalledTimes(1);
		expect(turnOn).toHaveBeenCalledTimes(2);
		expect(mockUnlock).not.toHaveBeenCalled();
		expect(at()).toBe("Advanced protection is on");
		expect(drafts[0]?.forgetSecrets).toHaveBeenCalled();
	});

	it("asks for the one password once the secret is gone: in the background, or after some minutes", async () => {
		const tree = await stopped();
		act(() => appState("inactive"));
		expect(drafts[0]?.forgetSecrets).not.toHaveBeenCalled();
		act(() => appState("background"));
		expect(drafts[0]?.forgetSecrets).toHaveBeenCalledTimes(1);
		drafts[0]?.prove.mockReturnValue(false);
		await press(tree, "Try again");
		expect(turnOn).toHaveBeenCalledTimes(1);
		expect(at()).toBe("Finish turning it on");
		typeInto(tree, "Your new password", NEW);
		await press(tree, "Turn on");
		expect(mockUnlock.mock.lastCall?.[0]).toBe(NEW);
		expect(turnOn).toHaveBeenCalledTimes(2);
	});
});

describe("a phone that has the keys", () => {
	it("finishes with one password, and says which", async () => {
		const tree = await open("unfinished");
		expect(at()).toBe("Finish turning it on");
		typeInto(tree, "Your new password", NEW);
		await press(tree, "Turn on");
		expect(mockMake).not.toHaveBeenCalled();
		expect(turnOn).toHaveBeenCalledTimes(1);
	});

	it("turns on again after the first screen in short, with the password it has", async () => {
		const tree = await open("keyed");
		expect(words(tree)).toContain("The website shows nothing");
		expect(words(tree)).not.toContain("choose a new password");
		await press(tree, "Continue");
		typeInto(tree, "Your password", OLD);
		await press(tree, "Turn on");
		expect(words(tree)).toContain("Your password stays the same");
	});

	it.each(["error", "away"] as const)(
		"says nothing of a saved key or a new password when it could not ask (%s)",
		async (status) => {
			const tree = await open(status);
			expect(at()).toBe("Turn on Advanced protection");
			await press(tree, "Continue");
			expect(words(tree)).not.toContain("Your recovery key is saved");
			expect(() => typeInto(tree, "Your new password", OLD)).toThrow();
			typeInto(tree, "Your password", OLD);
			await press(tree, "Turn on");
			expect(turnOn).toHaveBeenCalledTimes(1);
		},
	);

	it("starts from the beginning when the keys are gone from the server", async () => {
		const { KeyFlowError } = jest.requireActual("@retrospend/crypto/client");
		mockUnlock.mockRejectedValue(new KeyFlowError("notFound"));
		const tree = await open("unfinished");
		typeInto(tree, "Your new password", NEW);
		await press(tree, "Turn on");
		expect(at()).toBe("Turn on Advanced protection");
		expect(words(tree)).toContain("You save a recovery key");
		expect(turnOn).not.toHaveBeenCalled();
	});

	it("can make another recovery key first", async () => {
		const tree = await open("unfinished");
		await press(tree, "Make new key");
		expect(onMakeKey).toHaveBeenCalledTimes(1);
		expect(protectionRun.get(scope)).toBeNull();
	});
});
