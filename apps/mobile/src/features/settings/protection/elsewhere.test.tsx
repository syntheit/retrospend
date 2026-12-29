import { KeyFlowError } from "@retrospend/crypto/client";
import { accountScope } from "@/data/scope";
import { SUPPORTED_LOCALES } from "@/lib/i18n";
import {
	type ProtectionLifecycle,
	ProtectionLifecycleContext,
	type TurnResult,
	type WayOut,
} from "@/protection/lifecycle-context";
import { protectionState } from "@/protection/state";
import { holdSheet } from "@/ui/openSheets";
import { SHEET_LEAVES_MS } from "@/ui/sheetContext";
import {
	act,
	flush,
	mount,
	press,
	type Tree,
	type,
	wait,
	words,
	world,
} from "../../../../test/harness";
import { ElsewhereOffer } from "./ElsewhereOffer";
import { ProtectionScreen } from "./ProtectionScreen";
import { ResumeProtection } from "./ResumeProtection";
import { RunSheet } from "./RunSheet";
import { protectionRun } from "./run";
import { TurnOnSheet } from "./TurnOnSheet";
import { useProtectionRow } from "./useProtectionRow";

// The server says protection is off while this phone still holds the account
// as protected: the person decides, and nothing is sent without them.
const mockPush = jest.fn();
let mockPath = "/home";
jest.mock("expo-router", () => ({
	router: { push: (to: string) => mockPush(to) },
	usePathname: () => mockPath,
}));
const mockAlert = jest.fn();
jest.mock("@/ui/alert", () => ({
	showAlert: (...a: unknown[]) => mockAlert(...a),
}));
let mockLock = "open";
jest.mock("@/protection/useLock", () => ({ useLock: () => mockLock }));
const mockDismissed: (() => void)[] = [];
/** iOS says when a sheet has left; off, only the timer is left. */
let mockTells = true;
// The sheet with its way out, as the header's X calls it.
jest.mock("@/ui/Sheet", () => {
	const { useEffect, useRef } = require("react");
	const { Pressable, Text } = require("react-native");
	const { BarNote } = require("@/ui/BarNote");
	return {
		Sheet: ({
			visible,
			children,
			footer,
			onClose,
			onDismissed,
			title,
			note,
		}: {
			note?: string | null;
			visible?: boolean;
			children?: unknown;
			footer?: unknown;
			onClose: () => void;
			onDismissed?: () => void;
			title?: string;
		}) => {
			if (onDismissed) mockDismissed.push(onDismissed);
			const was = useRef(false);
			useEffect(() => {
				if (was.current && visible === false && mockTells) onDismissed?.();
				was.current = visible !== false;
			});
			return visible === false
				? null
				: ([
						<Pressable accessibilityLabel="Close" key="x" onPress={onClose} />,
						<Text key="t">{title}</Text>,
						children,
						<BarNote key="n" text={note} />,
						footer,
					] as never);
		},
		useSheetBodySize: () => ({}),
	};
});
// A text action is spoken by its own words; the tests press it by them.
jest.mock("@/ui/TextAction", () => {
	const { Pressable, Text } = require("react-native");
	return {
		TextAction: ({
			label,
			onPress,
		}: {
			label: string;
			onPress: () => void;
		}) => (
			<Pressable accessibilityLabel={label} onPress={onPress}>
				<Text>{label}</Text>
			</Pressable>
		),
	};
});
jest.mock("@/ui/Button", () => require("../../../../test/native").buttonMock);
jest.mock("@/ui/Glyph", () => ({ Glyph: () => null }));
jest.mock("@/ui/LoadingIndicator", () => ({ LoadingIndicator: () => null }));
jest.mock("@/ui/Screen", () => ({
	Screen: ({ children }: { children: unknown }) => children,
}));
jest.mock("@/features/feedback/runtime", () => ({
	getErrorLog: () => ({ keepStop: async () => undefined }),
}));
jest.mock("@/crypto/native", () => ({ getPrimitives: jest.fn() }));
jest.mock("@/lib/secure-store", () => ({
	secureStore: {
		getItemAsync: async () => null,
		setItemAsync: async () => undefined,
	},
}));
jest.mock("@/auth/enable", () => ({ phoneEnableCallbacks: () => null }));
jest.mock("@/auth/new-key", () => ({ phoneNewKeyCallbacks: () => null }));
const mockUnlock = jest.fn(async (_password: string) => undefined);
jest.mock("@/protection/key-holder", () => ({
	keyHolderFor: () => ({
		unlock: mockUnlock,
		adopt: jest.fn(),
		proved: mockProved,
	}),
}));
const mockProved = jest.fn();
const mockProve = jest.fn();
jest.mock("@/auth/prove-password", () => ({
	provePassword: (input: object) => mockProve(input),
}));
jest.mock("./NewKeySheet", () => ({ NewKeySheet: () => null }));
jest.mock("@/features/entry/SyncIssues", () => ({ SyncIssues: () => null }));
jest.mock("@/features/settings/webPages", () => ({ openWebPage: jest.fn() }));

type Send = NonNullable<ProtectionLifecycle["sendOn"]>;
const sendOn = jest.fn<ReturnType<Send>, Parameters<Send>>();
const exportData = jest.fn(async (..._: unknown[]) => {
	throw new Error("no file in a test");
});
const turnOn = jest.fn();
const turnOff = jest.fn();
let pending: { unsent: number; way?: WayOut } | null;
let issues: unknown[];
const listeners = new Set<() => void>();
const lifecycle = {
	unsettled: async () => null,
	settle: async () => "settled",
	turnOn,
	turnOff,
	sendOn,
	turnedOffElsewhere: () => pending,
	resumable: async () => "off",
	status: () => ({ sync: "ok", issues: 0, lastSyncedAt: null }),
	issues: async () => issues,
	exportData: (...a: unknown[]) => exportData(...a),
	subscribe(tell: () => void) {
		listeners.add(tell);
		return () => listeners.delete(tell);
	},
} as unknown as ProtectionLifecycle;
const change = (next: typeof pending) =>
	act(async () => {
		pending = next;
		for (const tell of [...listeners]) tell();
	});

let accounts = 0;
let scope: string;

beforeEach(async () => {
	jest.clearAllMocks();
	listeners.clear();
	mockDismissed.length = 0;
	mockTells = true;
	mockPath = "/home";
	mockLock = "open";
	issues = [];
	pending = { unsent: 3 };
	sendOn.mockImplementation(async () => ({ ok: true }));
	world.me.id = `me${++accounts}`;
	scope = accountScope("https://example.test", world.me.id);
	protectionRun.keepOnly(null);
	protectionRun.keepOnly(scope);
	world.api = { protection: {}, platform: {} } as never;
	await protectionState.learn(scope, { protection: "ON" });
});

const wrap = (
	child: React.ReactNode,
	over: ProtectionLifecycle = lifecycle,
) => (
	<ProtectionLifecycleContext.Provider value={over}>
		{child}
	</ProtectionLifecycleContext.Provider>
);
const app = (over?: ProtectionLifecycle) =>
	mount(
		wrap(
			<>
				<ElsewhereOffer />
				<RunSheet />
			</>,
			over,
		),
	);
/** Past the wait for another sheet to leave. */
const settle = () => wait(SHEET_LEAVES_MS + 20);
const SAYS = "The server reports protection as turned off for this account.";
const AGAIN_WARNING = "If you didn't turn it off, don't continue.";
const READABLE = "After that, the server can read new entries.";
const WARNING = `Only continue if you turned it off. ${READABLE}`;
const opened = async () => {
	const tree = await app();
	await settle();
	return tree;
};
/** From the sheet to the password step. */
const toPassword = async () => {
	const tree = await opened();
	press(tree, "Turn off here");
	await settle();
	return tree;
};
const confirm = async (tree: Tree) => {
	type(tree, "Your password", "right horse");
	await act(async () => press(tree, "Turn off here"));
	await flush();
};

it("opens by itself with what the server says, the count and three choices", async () => {
	const tree = await opened();
	const text = words(tree);
	expect(text).toContain(SAYS);
	expect(text).toContain("3 changes on this phone have not been sent.");
	expect(text).toContain(WARNING);
	for (const label of [
		"Keep it on here",
		"Turn off here",
		"Sign out and discard",
	])
		expect(
			tree.root.findAll((n) => n.props.accessibilityLabel === label).length,
		).toBeGreaterThan(0);
	expect(sendOn).not.toHaveBeenCalled();
});

it.each([
	[0, "No changes on this phone are waiting to be sent."],
	[1, "1 change on this phone has not been sent."],
])("says the count for %i", async (unsent, line) => {
	pending = { unsent };
	expect(words(await opened())).toContain(line);
});

it("updates the count while the sheet and the password step are open", async () => {
	const tree = await opened();
	await change({ unsent: 5 });
	expect(words(tree)).toContain("5 changes on this phone have not been sent.");
	press(tree, "Turn off here");
	await settle();
	await change({ unsent: 1 });
	expect(words(tree)).toContain("1 change on this phone has not been sent.");
});

/** What the export asks for once the person said yes to the last alert. */
const exported = async () => {
	const buttons = mockAlert.mock.calls.at(-1)?.[2] as {
		text: string;
		onPress?: () => void;
	}[];
	await act(async () => buttons.find((b) => b.text === "Export")?.onPress?.());
	return exportData.mock.calls;
};

describe("a turn-off that left records out", () => {
	const MAY_HAVE = "This phone may have records the server doesn't.";
	const has = (tree: Tree, label: string) =>
		tree.root.findAll((n) => n.props.accessibilityLabel === label).length > 0;

	it("says so, offers the export first, and goes on only with that said and the password", async () => {
		pending = { unsent: 1, way: "accept" };
		const tree = await opened();
		expect(words(tree)).toContain(
			"Protection was turned off without some records.",
		);
		expect(words(tree)).toContain(MAY_HAVE);
		press(tree, "Export your data");
		// With the rows as they are, should the files not come out.
		expect(await exported()).toEqual([[{ records: true }]]);
		press(tree, "Turn off here");
		await settle();
		expect(words(tree)).toContain(MAY_HAVE);
		expect(words(tree)).toContain(WARNING);
		await confirm(tree);
		expect(sendOn.mock.calls[0]?.[2]).toEqual({ without: true });
	});

	it("says how the export ended in the sheet, and over the page once the sheet is closed", async () => {
		pending = { unsent: 1, way: "accept" };
		const message = "Couldn't export.";
		const tree = await opened();
		press(tree, "Export your data");
		await exported();
		await flush();
		expect(world.sheetToast.show.mock.calls).toEqual([[{ message }]]);
		expect(world.toast.show).not.toHaveBeenCalled();

		let fail!: (e: Error) => void;
		exportData.mockReturnValueOnce(
			new Promise((_, reject) => {
				fail = reject;
			}) as never,
		);
		press(tree, "Export your data");
		await exported();
		press(tree, "Close");
		await settle();
		await act(async () => fail(new Error("no")));
		await flush();
		expect(world.toast.show.mock.calls).toEqual([[{ message }]]);
		expect(world.sheetToast.show).toHaveBeenCalledTimes(1);
	});

	it("an ordinary one is never confirmed as if that had been said", async () => {
		pending = { unsent: 1, way: "confirm" };
		const tree = await toPassword();
		expect(words(tree)).not.toContain(MAY_HAVE);
		await confirm(tree);
		expect(sendOn.mock.calls[0]?.[2]).toBeUndefined();
	});

	it("turned on again since: it goes on with the new data, and does not say that protection is off", async () => {
		pending = { unsent: 0, way: "again" };
		const tree = await opened();
		expect(words(tree)).toContain(
			"Protection was turned off without some records, then on again.",
		);
		expect(has(tree, "Turn off here")).toBe(false);
		expect(words(tree)).toContain(AGAIN_WARNING);
		expect(words(tree)).not.toContain(READABLE);
		press(tree, "Use the new data");
		await settle();
		type(tree, "Your password", "right horse");
		await act(async () => press(tree, "Use the new data"));
		await flush();
		expect(sendOn.mock.calls[0]?.[2]).toEqual({ without: true });
		expect(world.toast.show).toHaveBeenCalledWith({
			message: "This phone uses the new data now.",
		});
	});

	it("without an upload this phone knows of, it says that and not that records were lost, offers the export, and goes on only with that said", async () => {
		pending = { unsent: 1, way: "lacking" };
		const tree = await opened();
		expect(words(tree)).toContain(SAYS);
		expect(words(tree)).toContain(MAY_HAVE);
		expect(words(tree)).toContain(WARNING);
		expect(words(tree)).not.toContain("without some records");
		press(tree, "Export your data");
		expect(await exported()).toEqual([[{ records: true }]]);
		press(tree, "Turn off here");
		await settle();
		expect(words(tree)).toContain(MAY_HAVE);
		await confirm(tree);
		expect(sendOn.mock.calls[0]?.[2]).toEqual({ without: true });
	});

	it("the same, turned on again since: it goes on with the new data", async () => {
		pending = { unsent: 0, way: "lackingAgain" };
		const tree = await opened();
		expect(words(tree)).toContain("Protection was turned off and on again.");
		expect(words(tree)).toContain(MAY_HAVE);
		expect(words(tree)).toContain(AGAIN_WARNING);
		expect(words(tree)).not.toContain(READABLE);
		expect(words(tree)).not.toContain("without some records");
		expect(has(tree, "Turn off here")).toBe(false);
		expect(has(tree, "Export your data")).toBe(true);
		press(tree, "Use the new data");
		await settle();
		type(tree, "Your password", "right horse");
		await act(async () => press(tree, "Use the new data"));
		await flush();
		expect(sendOn.mock.calls[0]?.[2]).toEqual({ without: true });
		expect(world.toast.show).toHaveBeenCalledWith({
			message: "This phone uses the new data now.",
		});
	});

	it("and says nothing of sending or of protection being off, while it runs and when it fails", async () => {
		pending = { unsent: 2, way: "again" };
		let finish = (_: TurnResult) => {};
		sendOn.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finish = resolve;
				}),
		);
		const tree = await opened();
		press(tree, "Use the new data");
		await settle();
		type(tree, "Your password", "right horse");
		await act(async () => press(tree, "Use the new data"));
		await flush();
		const quiet = () =>
			expect(words(tree)).not.toMatch(/sending|sent|turn(ing)? off|is on/i);
		expect(words(tree)).toContain("Reading your data");
		quiet();
		await act(async () => finish({ ok: false, reason: "changed" }));
		await flush();
		expect(words(tree)).toContain("Use the new data");
		expect(words(tree)).toContain("Couldn't finish.");
		quiet();
		press(tree, "Try again");
		expect(protectionRun.get(scope)).toEqual({
			phase: "confirm",
			direction: "send",
		});
	});

	it.each(["again", "lackingAgain"] as const)(
		"the settings row and the page say that it was turned off and on again (%s)",
		async (way) => {
			pending = { unsent: 0, way };
			for (const screen of [<ProtectionScreen key="p" />, <Row key="r" />]) {
				const tree = await mount(wrap(screen));
				expect(words(tree)).toContain(
					"Protection was turned off and on again.",
				);
				expect(words(tree)).not.toContain(
					"The server reports protection as off.",
				);
			}
		},
	);

	it("with nothing to prove it there is the export and signing out, which warns also with nothing unsent", async () => {
		pending = { unsent: 0, way: "leave" };
		const tree = await opened();
		expect(words(tree)).toContain(
			"The server can't show that it has your data. Export it before you sign out.",
		);
		expect(has(tree, "Export your data")).toBe(true);
		expect(has(tree, "Turn off here")).toBe(false);
		expect(has(tree, "Sign out and discard")).toBe(false);
		await act(async () => press(tree, "Sign out"));
		await flush();
		expect(mockAlert).toHaveBeenCalledTimes(1);
		expect(world.signOut).not.toHaveBeenCalled();
	});
});

it("calls sendOn only after a password typed for that run", async () => {
	const tree = await toPassword();
	expect(mockPush).toHaveBeenCalledWith("/settings/protection");
	// Without a password typed, the confirm is off.
	expect(() => press(tree, "Turn off here")).toThrow();
	expect(sendOn).not.toHaveBeenCalled();
	await confirm(tree);
	expect(mockUnlock).toHaveBeenCalledWith("right horse", expect.anything());
	expect(sendOn).toHaveBeenCalledTimes(1);
	expect(world.toast.show).toHaveBeenCalledWith({
		message: "Advanced protection is off on this phone.",
	});
});

describe("an account whose keys a password reset deleted meanwhile", () => {
	const noKeys = () =>
		mockUnlock.mockRejectedValueOnce(new KeyFlowError("notFound"));
	beforeEach(() => {
		mockProve.mockReset();
		mockProved.mockReset();
	});

	it("sends once the server took the new password", async () => {
		noKeys();
		mockProve.mockResolvedValueOnce({ ok: true, secret: "derived" });
		await confirm(await toPassword());
		expect(mockProve.mock.calls[0]?.[0]).toMatchObject({
			password: "right horse",
			userId: world.me.id,
		});
		expect(mockProved).toHaveBeenCalledWith("derived");
		expect(sendOn).toHaveBeenCalledTimes(1);
	});

	it.each([
		["wrongPassword", "Wrong password"],
		["notMoved", "Sign in once on the web, then try again."],
		["network", "Couldn't finish. Try again."],
	])("sends nothing on %s, and says so", async (reason, line) => {
		noKeys();
		mockProve.mockResolvedValueOnce({ ok: false, reason });
		const tree = await toPassword();
		await confirm(tree);
		expect(words(tree)).toContain(line);
		expect(mockProved).not.toHaveBeenCalled();
		expect(sendOn).not.toHaveBeenCalled();
	});

	it("one that has keys is never signed in again: a wrong password stays one", async () => {
		mockUnlock.mockRejectedValueOnce(new KeyFlowError("wrongPassword"));
		await confirm(await toPassword());
		expect(mockProve).not.toHaveBeenCalled();
		expect(sendOn).not.toHaveBeenCalled();
	});
});

it("sends nothing when the password is wrong", async () => {
	mockUnlock.mockRejectedValueOnce(new Error("wrong"));
	await confirm(await toPassword());
	expect(sendOn).not.toHaveBeenCalled();
});

it("sends nothing when the server says protected again before the password is checked", async () => {
	const tree = await toPassword();
	// Nothing tells the screen: it changed while the keys were opening.
	mockUnlock.mockImplementationOnce(async () => {
		pending = null;
	});
	await confirm(tree);
	expect(mockUnlock).toHaveBeenCalledTimes(1);
	expect(sendOn).not.toHaveBeenCalled();
});

it("closes both steps when the server says protected again", async () => {
	const tree = await opened();
	await change(null);
	expect(words(tree)).not.toContain(SAYS);
	await change({ unsent: 3 });
	// Closed for good, not only hidden.
	expect(words(tree)).not.toContain(SAYS);
	const second = await toPasswordFrom(tree);
	await change(null);
	expect(words(second)).not.toContain(SAYS);
	expect(protectionRun.get(scope)).toBeNull();
});
async function toPasswordFrom(tree: Tree) {
	await act(async () => protectionRun.choose(scope, "app"));
	press(tree, "Turn off here");
	await settle();
	return tree;
}

it.each(["Keep it on here", "Close"])(
	"%s closes the sheet, starts nothing, and it does not come back by itself",
	async (label) => {
		const tree = await opened();
		press(tree, label);
		await settle();
		expect(words(tree)).not.toContain(SAYS);
		await change({ unsent: 4 });
		await change(null);
		await change({ unsent: 4 });
		await settle();
		expect(words(tree)).not.toContain(SAYS);
		// Another screen of the same app start asks nothing either.
		const again = await opened();
		expect(words(again)).not.toContain(SAYS);
		expect(protectionRun.get(scope)).toBeNull();
		expect(sendOn).not.toHaveBeenCalled();
		expect(mockUnlock).not.toHaveBeenCalled();
	},
);

it("starts nothing by waiting, with the sheet open or after it", async () => {
	jest.useFakeTimers();
	try {
		const tree = await app();
		await act(async () => jest.advanceTimersByTimeAsync(60 * 60_000));
		expect(words(tree)).toContain(SAYS);
		press(tree, "Turn off here");
		await act(async () => jest.advanceTimersByTimeAsync(60 * 60_000));
		expect(protectionRun.get(scope)).toEqual({
			phase: "confirm",
			direction: "send",
		});
		expect(sendOn).not.toHaveBeenCalled();
	} finally {
		jest.useRealTimers();
	}
});

it("asks again after an app restart, and starts nothing by it", async () => {
	const first = await toPassword();
	await act(async () => first.unmount());
	// A new start of the app: the store begins empty.
	protectionRun.keepOnly(null);
	protectionRun.keepOnly(scope);
	const tree = await opened();
	expect(words(tree)).toContain(SAYS);
	expect(protectionRun.get(scope)).toBeNull();
	expect(sendOn).not.toHaveBeenCalled();
});

it("signs out through the app's sign-out, with its warning", async () => {
	world.unsynced = 2;
	const tree = await opened();
	await act(async () => press(tree, "Sign out and discard"));
	expect(mockAlert).toHaveBeenCalledWith(
		"Sign out?",
		"2 changes aren't synced yet. Signing out discards them. To get back in you need your password.",
		expect.anything(),
	);
	expect(world.signOut).not.toHaveBeenCalled();
	expect(sendOn).not.toHaveBeenCalled();
});

it("says Sign out with nothing waiting, and asks as elsewhere in the app", async () => {
	pending = { unsent: 0, way: "confirm" };
	const tree = await opened();
	expect(words(tree)).not.toContain("Sign out and discard");
	await act(async () => press(tree, "Sign out"));
	expect(mockAlert.mock.calls[0]?.slice(0, 2)).toEqual([
		"Sign out?",
		"To get back in you need your password.",
	]);
	expect(world.signOut).not.toHaveBeenCalled();
});

it("says that it discards as soon as a change waits, and asks", async () => {
	pending = { unsent: 0, way: "confirm" };
	const tree = await opened();
	world.unsynced = 1;
	await change({ unsent: 1, way: "confirm" });
	expect(() => press(tree, "Sign out")).toThrow();
	await act(async () => press(tree, "Sign out and discard"));
	expect(mockAlert).toHaveBeenCalledTimes(1);
	expect(world.signOut).not.toHaveBeenCalled();
});

describe("waits to open", () => {
	it("while another sheet is up", async () => {
		const release = holdSheet();
		const tree = await opened();
		expect(words(tree)).not.toContain(SAYS);
		await act(async () => release());
		await settle();
		expect(words(tree)).toContain(SAYS);
	});

	it.each(["/account", "/account/security", "/settings/protection"])(
		"while %s covers the tabs",
		async (path) => {
			mockPath = path;
			expect(words(await opened())).not.toContain(SAYS);
		},
	);

	it("while the app is locked", async () => {
		mockLock = "locked";
		expect(words(await opened())).not.toContain(SAYS);
	});

	it("while a run is under way", async () => {
		turnOff.mockReturnValue(new Promise(() => undefined));
		protectionRun.show(scope, "off");
		const tree = await app();
		await confirmOff(tree);
		expect(protectionRun.get(scope)?.phase).toBe("running");
		await settle();
		expect(words(tree)).not.toContain(SAYS);
	});
	async function confirmOff(tree: Tree) {
		type(tree, "Your password", "right horse");
		await act(async () => press(tree, "Turn off"));
		await flush();
	}
});

describe.each([
	[
		"an ordinary account",
		() => {
			pending = null;
			return lifecycle;
		},
	],
	[
		"wiring without turnedOffElsewhere",
		() => ({ ...lifecycle, turnedOffElsewhere: undefined }),
	],
	["wiring without sendOn", () => ({ ...lifecycle, sendOn: undefined })],
] as const)("%s", (_, make) => {
	it("sees nothing new", async () => {
		const over = make() as unknown as ProtectionLifecycle;
		issues = [{ id: "a", kind: "refused", error: { code: "x" } }];
		const tree = await app(over);
		await settle();
		expect(words(tree)).not.toContain(SAYS);
		const page = await mount(wrap(<ProtectionScreen />, over));
		await flush();
		expect(words(page)).toContain("Turn off");
		expect(words(page)).not.toContain("reports protection");
		expect(words(page)).not.toContain("Some changes were refused.");
	});
});

it("is dropped on an account switch and on sign-out", async () => {
	const tree = await opened();
	await act(async () => protectionRun.keepOnly("other"));
	expect(words(tree)).not.toContain(SAYS);
	expect(protectionRun.getChoice(scope)).toBeNull();
	expect(protectionRun.getChoice("other")).toBeNull();
	protectionRun.choose(scope, "app");
	expect(protectionRun.getChoice("other")).toBeNull();
	await act(async () => {
		protectionRun.keepOnly(scope);
		protectionRun.choose(scope, "app");
		protectionRun.drop();
	});
	expect(protectionRun.getChoice(scope)).toBeNull();
});

it("starts nothing for another account that signs in while the sheet leaves", async () => {
	mockTells = false;
	const tree = await opened();
	press(tree, "Turn off here");
	await act(async () => protectionRun.keepOnly("other"));
	await wait(3 * SHEET_LEAVES_MS + 20);
	expect(protectionRun.get("other")).toBeNull();
	expect(mockPush).not.toHaveBeenCalled();
});

function Row() {
	return useProtectionRow().row;
}

it("after a decline, the page says it and opens the sheet again, and Security says neither", async () => {
	const tree = await mount(wrap(<ProtectionScreen />));
	const text = words(tree);
	expect(text).toContain("The server reports protection as off.");
	expect(text).not.toContain("Turn off");
	expect(text).not.toContain("Turn on");
	press(tree, "Review");
	expect(words(tree)).toContain(SAYS);
	press(tree, "Turn off here");
	await settle();
	expect(protectionRun.get(scope)).toEqual({
		phase: "confirm",
		direction: "send",
	});
	expect(mockPush).not.toHaveBeenCalled();
	const row = await mount(wrap(<Row />));
	const title = row.root.findAll(
		(n) => n.props.title === "Advanced protection",
	);
	expect(title[0]?.props.end).toBeDefined();
	expect(words(row)).not.toMatch(/\bO(n|ff)\b/);
});

it("does not leave the sheet waiting on a page that was left", async () => {
	const tree = await mount(wrap(<ProtectionScreen />));
	press(tree, "Review");
	await act(async () => tree.unmount());
	expect(protectionRun.getChoice(scope)).toBeNull();
});

it("opens no password step for a page that was left in between", async () => {
	mockTells = false;
	const tree = await mount(wrap(<ProtectionScreen />));
	press(tree, "Review");
	press(tree, "Turn off here");
	await act(async () => tree.unmount());
	await wait(3 * SHEET_LEAVES_MS + 20);
	expect(protectionRun.get(scope)).toBeNull();
});

it("does not also ask to finish an earlier run", async () => {
	await mount(wrap(<ResumeProtection />));
	await flush();
	expect(mockAlert).not.toHaveBeenCalled();
	pending = null;
	await mount(wrap(<ResumeProtection />));
	await flush();
	expect(mockAlert).toHaveBeenCalledTimes(1);
});

describe("the run", () => {
	function held() {
		const run = {} as {
			report: Parameters<Send>[0];
			signal: AbortSignal;
			finish: (r: TurnResult) => void;
		};
		sendOn.mockImplementation((onProgress, signal) => {
			run.report = onProgress;
			run.signal = signal;
			return new Promise((resolve) => {
				run.finish = resolve;
			});
		});
		return run;
	}

	it("shows its progress, stops, and Try again asks for the password again", async () => {
		const run = held();
		const tree = await toPassword();
		await confirm(tree);
		await act(async () => run.report({ step: "sending", done: 2, total: 7 }));
		expect(words(tree)).toContain("Sending changes");
		expect(words(tree)).toContain("2 of 7");
		press(tree, "Stop");
		expect(run.signal.aborted).toBe(true);
		await act(async () => run.finish({ ok: false, reason: "offline" }));
		expect(words(tree)).toContain("Stopped.");
		expect(words(tree)).not.toContain("Protection is");
		press(tree, "Try again");
		await flush();
		expect(sendOn).toHaveBeenCalledTimes(1);
		await confirm(tree);
		expect(sendOn).toHaveBeenCalledTimes(2);
	});

	it.each([
		["offline", "Can't reach the server.", "Try again"],
		[
			"changed",
			"The server now says protection is on, so nothing more was sent.",
			"Close",
		],
		[
			"server_incomplete",
			"The server doesn't have all your data, so nothing was deleted here.",
			"Close",
		],
		["failed", "Couldn't finish.", "Try again"],
	] as const)("ends for %s with what is true", async (reason, why, action) => {
		sendOn.mockResolvedValue({ ok: false, reason });
		const tree = await toPassword();
		await confirm(tree);
		expect(words(tree)).toContain(why);
		expect(words(tree)).not.toContain("Protection is");
		expect(words(tree)).not.toContain("couldn't confirm");
		expect(() => press(tree, action)).not.toThrow();
		expect(protectionRun.getDoubt(scope)).toBeNull();
	});

	it("offers Export beside Close when the server does not hold everything", async () => {
		sendOn.mockResolvedValue({ ok: false, reason: "server_incomplete" });
		const tree = await toPassword();
		await confirm(tree);
		press(tree, "Export your data");
		expect(mockAlert).toHaveBeenCalledWith(
			"Export a readable copy?",
			expect.any(String),
			expect.anything(),
		);
		expect(await exported()).toEqual([[{ records: true }]]);
		expect(sendOn).toHaveBeenCalledTimes(1);
	});
});

it("says on the page that changes were refused, once protection is off on this phone", async () => {
	pending = null;
	await protectionState.turnedOff(scope);
	issues = [{ id: "a", kind: "refused", error: { code: "x" } }];
	const tree = await mount(wrap(<ProtectionScreen />));
	await flush();
	expect(words(tree)).toContain("Off");
	expect(words(tree)).toContain("Some changes were refused.");
});

it("says that records are not on the server when only those are listed, as none was refused", async () => {
	pending = null;
	await protectionState.turnedOff(scope);
	const choice = {
		id: "b",
		kind: "set_aside",
		at: "2026-12-24T12:00:00.000Z",
		ended: true,
		keeps: "export",
		rows: [
			{
				...{ table: "Expense", rowId: "x", record: "x", change: "added" },
				...{ mine: { title: "Taxi" }, was: null, madeAt: [] },
			},
		],
	};
	issues = [choice];
	const only = await mount(wrap(<ProtectionScreen />));
	await flush();
	expect(words(only)).toContain("Some records are not on the server.");
	expect(words(only)).not.toContain("Some changes were refused.");
	issues = [choice, { id: "a", kind: "refused", error: { code: "x" } }];
	const both = await mount(wrap(<ProtectionScreen />));
	await flush();
	expect(words(both)).toContain("Some changes were refused.");
	expect(words(both)).not.toContain("Some records are not on the server.");
});

it("says nothing of refused changes on a page whose wiring cannot send", async () => {
	pending = null;
	await protectionState.turnedOff(scope);
	issues = [{ id: "a", kind: "refused", error: { code: "x" } }];
	const over = { ...lifecycle, sendOn: undefined };
	const tree = await mount(wrap(<ProtectionScreen />, over));
	await flush();
	expect(words(tree)).not.toContain("Some changes were refused.");
});

it("has words for the count in every language", () => {
	for (const locale of SUPPORTED_LOCALES) {
		const { elsewhere } = require(
			`@retrospend/i18n/messages/${locale}/protection.json`,
		) as { elsewhere: Record<string, string> };
		expect([locale, elsewhere.unsent?.includes("=0 {")]).toEqual([
			locale,
			true,
		]);
	}
});

it("has words of its own for the question, the run and its row, in every language", () => {
	const of = (locale: string) =>
		require(`@retrospend/i18n/messages/${locale}/protection.json`) as Record<
			"elsewhere" | "send" | "run" | "reason" | "issues",
			Record<string, string>
		>;
	const lines = (locale: string) => {
		const { elsewhere, send, run, reason, issues } = of(locale);
		return [
			...Object.values(elsewhere ?? {}),
			...Object.values(send ?? {}),
			run?.sending,
			reason?.server_incomplete,
			issues?.held,
		];
	};
	const english = lines("en");
	for (const locale of SUPPORTED_LOCALES) {
		const said = lines(locale);
		expect([locale, said.length, said.every(Boolean)]).toEqual([
			locale,
			english.length,
			true,
		]);
		if (locale !== "en")
			expect(said.filter((line) => english.includes(line))).toEqual([]);
	}
});

const field = (tree: Tree) =>
	tree.root.findAll(
		(n) =>
			/^Your (new )?password$/.test(String(n.props.accessibilityLabel)) &&
			typeof n.props.onChangeText === "function",
	)[0]?.props.value;

describe.each([
	["on", "Turn on"],
	["off", "Turn off"],
	["send", "Turn off here"],
] as const)("a password typed for %s", (direction, button) => {
	const show = () =>
		act(async () => {
			protectionRun.show(scope, direction);
		});
	const closers: [string, (tree: Tree) => Promise<unknown>][] = [
		["its dismissal", async (tree) => act(async () => press(tree, "Close"))],
		[
			"an account switch",
			() =>
				act(async () => {
					protectionRun.keepOnly("other");
					protectionRun.keepOnly(scope);
				}),
		],
		["a dropped session", () => act(async () => protectionRun.drop())],
		[
			"another direction",
			() =>
				act(async () => {
					protectionRun.show(scope, direction === "on" ? "off" : "on");
				}),
		],
	];
	if (direction === "send")
		closers.push([
			"the server saying protected again",
			async () => {
				await change(null);
				await change({ unsent: 3 });
			},
		]);

	it.each(closers)("is gone after %s", async (_, close) => {
		const tree = await mount(
			wrap(
				<>
					<TurnOnSheet
						host="page"
						read={{
							status: "unfinished",
							isRead: true,
							reload: async () => undefined,
							keyMadeAt: undefined,
						}}
					/>
					<RunSheet />
				</>,
			),
		);
		await show();
		const label = direction === "on" ? "Your new password" : "Your password";
		type(tree, label, "right horse");
		await close(tree);
		await show();
		expect(field(tree)).toBe("");
		expect(() => press(tree, button)).toThrow();
		await flush();
		expect(mockUnlock).not.toHaveBeenCalled();
		for (const run of [turnOn, turnOff, sendOn])
			expect(run).not.toHaveBeenCalled();
	});
});

it("opens the password step once for two taps", async () => {
	const tree = await opened();
	const tap = tree.root.findAll(
		(n) => n.props.accessibilityLabel === "Turn off here" && !!n.props.onPress,
	)[0]?.props.onPress as () => void;
	act(() => {
		tap();
		tap();
	});
	// Past the first tap's timer too.
	await wait(3 * SHEET_LEAVES_MS + 20);
	expect(mockPush).toHaveBeenCalledTimes(1);
});

it("says nothing of sending while there is nothing to send, and what is so after", async () => {
	pending = { unsent: 0 };
	const run = {} as { finish: (r: TurnResult) => void };
	sendOn.mockImplementation(
		() =>
			new Promise((resolve) => {
				run.finish = resolve;
			}),
	);
	const tree = await toPassword();
	expect(words(tree)).toContain("Turn off on this phone");
	await confirm(tree);
	expect(words(tree)).toContain("Turning off protection");
	expect(words(tree)).toContain("Switching off");
	expect(words(tree)).not.toMatch(/Sending/);
	await act(async () => run.finish({ ok: true }));
	expect(world.toast.show).toHaveBeenCalledWith({
		message: "Advanced protection is off on this phone.",
	});
});

it("goes on saying sending while the changes it started with go down to none", async () => {
	sendOn.mockImplementation(() => new Promise(() => undefined));
	const tree = await toPassword();
	await confirm(tree);
	await change({ unsent: 0 });
	expect(words(tree)).toContain("Sending your changes");
	expect(words(tree)).toContain("Sending changes");
});

it("says on the Security row what the server reports", async () => {
	const row = await mount(wrap(<Row />));
	expect(words(row)).toContain("The server reports protection as off.");
});

it("opens the password step when the first sheet says it has left, and only once", async () => {
	mockTells = false;
	const tree = await opened();
	press(tree, "Turn off here");
	expect(protectionRun.get(scope)).toBeNull();
	await act(async () => mockDismissed.at(-1)?.());
	expect(protectionRun.get(scope)?.phase).toBe("confirm");
	await settle();
	await wait(3 * SHEET_LEAVES_MS);
	expect(mockPush).toHaveBeenCalledTimes(1);
});

it("opens nothing for a dismissal that was no go-on", async () => {
	const tree = await opened();
	press(tree, "Keep it on here");
	await act(async () => mockDismissed.at(-1)?.());
	expect(protectionRun.get(scope)).toBeNull();
	expect(mockPush).not.toHaveBeenCalled();
});

it("Review asks again when the password step never showed", async () => {
	// No RunSheet here: the step is set and nothing shows it.
	const tree = await mount(wrap(<ProtectionScreen />));
	await act(async () => {
		protectionRun.show(scope, "send");
	});
	press(tree, "Review");
	expect(protectionRun.get(scope)).toBeNull();
	expect(words(tree)).toContain(SAYS);
});

it("opens the password step by the timer where no sheet says it has left", async () => {
	mockTells = false;
	const tree = await opened();
	press(tree, "Turn off here");
	expect(protectionRun.get(scope)).toBeNull();
	await wait(3 * SHEET_LEAVES_MS + 20);
	expect(protectionRun.get(scope)?.phase).toBe("confirm");
	expect(mockPush).toHaveBeenCalledTimes(1);
});
