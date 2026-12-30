import { useState } from "react";
import { accountScope } from "@/data/scope";
import {
	type ProtectionLifecycle,
	ProtectionLifecycleContext,
} from "@/protection/lifecycle-context";
import { protectionState } from "@/protection/state";
import {
	act,
	flush,
	mount,
	renderHook,
	type TestNode,
	type Tree,
	textOf,
	world,
} from "../../../../test/harness";
import { ProtectionScreen } from "./ProtectionScreen";
import { protectionRun } from "./run";
import { useNewKey } from "./useNewKey";
import { useProtectionRow } from "./useProtectionRow";

jest.mock("@/lib/secure-store", () => ({
	secureStore: {
		getItemAsync: async () => null,
		setItemAsync: async () => undefined,
	},
}));
jest.mock("@/features/feedback/runtime", () => ({
	getErrorLog: () => ({ keepStop: async () => undefined }),
}));
jest.mock("@/crypto/native", () => ({ getPrimitives: jest.fn() }));
jest.mock("@/auth/enable", () => ({
	phoneEnableCallbacks: () => null,
	whatIsInTheWay: async () => null,
}));
jest.mock("@/auth/new-key", () => ({ phoneNewKeyCallbacks: () => ({}) }));
jest.mock("@/protection/key-holder", () => ({
	keyHolderFor: () => ({ adopt: jest.fn(), unlock: async () => undefined }),
}));
/** The keys are this phone's, and it was never on with them. */
let mockIsOpen = false;
jest.mock("@/protection/made-keys", () => ({
	madeSetOf: async () =>
		mockIsOpen
			? { publicKey: "A", createdAt: "2026-10-01T15:00:00.000Z" }
			: null,
	isSetupOpen: async () => mockIsOpen,
}));
jest.mock("./NewKeySheet", () => ({ NewKeySheet: () => null }));
jest.mock("@/features/entry/SyncIssues", () => ({ SyncIssues: () => null }));
jest.mock("@/ui/Sheet", () => require("../../../../test/native").sheetMock);
jest.mock("@/ui/Button", () => require("../../../../test/native").buttonMock);
jest.mock("@/ui/Glyph", () => ({ Glyph: () => null }));
jest.mock("@/ui/Screen", () => ({
	Screen: ({ children }: { children: unknown }) => children,
}));
jest.mock("@/features/settings/webPages", () => ({ openWebPage: jest.fn() }));

/** The switch that was sent and may still land. */
let mayLand: "on" | "off" | null = null;
/** Whether the phone knows by now that the turn-on happened. */
const isKnownOn = () =>
	protectionState.peek(accountScope("https://example.test", world.me.id)) ===
	"protected";
const settle = jest.fn();
const toTell = new Set<() => void>();
const lifecycle = {
	// As the app answers: none that the phone knows to have happened.
	unsettled: async () => (mayLand === "on" && isKnownOn() ? null : mayLand),
	settle: () => settle(),
	issues: async () => [],
	status: () => ({
		sync: "offline",
		issues: 3,
		lastSyncedAt: null,
	}),
	subscribe: (tell: () => void) => {
		toTell.add(tell);
		return () => toTell.delete(tell);
	},
} as unknown as ProtectionLifecycle;

const scope = accountScope("https://example.test", "me1");
const json = (tree: unknown) =>
	JSON.stringify((tree as { toJSON(): unknown }).toJSON());
const wrap = (child: React.ReactElement) => (
	<ProtectionLifecycleContext.Provider value={lifecycle}>
		{child}
	</ProtectionLifecycleContext.Provider>
);

/** The page, drawn again as a phone does when its network state changes. */
let redraw = () => {};
function Page() {
	const [, set] = useState(0);
	redraw = () => set((n) => n + 1);
	return <ProtectionScreen />;
}

function Row() {
	return useProtectionRow().row;
}

beforeEach(() => {
	mayLand = null;
	settle.mockReset().mockResolvedValue("settled");
});

it("shows the confirm from the page's button, and nothing before it", async () => {
	protectionRun.keepOnly(scope);
	const tree = await mount(wrap(<ProtectionScreen />));
	expect(protectionRun.get(scope)).toBeNull();
	const turnOn = tree.root.findAll((n) => n.props.label === "Turn on")[0];
	act(() => ((turnOn as TestNode).props.onPress as () => void)());
	expect(protectionRun.get(scope)).toEqual({
		phase: "confirm",
		direction: "on",
	});
});

it("says neither On nor Off before the phone has looked for a turn-on that may still land", async () => {
	protectionRun.keepOnly(scope);
	world.api = { protection: {}, platform: {} } as never;
	let look!: (direction: null) => void;
	const slow = {
		...lifecycle,
		unsettled: () =>
			new Promise<null>((resolve) => {
				look = resolve;
			}),
	} as ProtectionLifecycle;
	const tree = await mount(
		<ProtectionLifecycleContext.Provider value={slow}>
			<ProtectionScreen />
		</ProtectionLifecycleContext.Provider>,
	);
	expect(json(tree)).not.toContain('"Off"');
	expect(json(tree)).not.toContain("Turn on");
	await act(async () => look(null));
	await flush();
	expect(json(tree)).toContain('"Off"');
});

it("offers only Turn on while protection is off", async () => {
	const tree = await mount(wrap(<ProtectionScreen />));
	expect(json(tree)).toContain("Turn on");
	expect(json(tree)).not.toContain("Export your data");
});

it("says Finish where Security does, for keys it was never turned on with", async () => {
	mockIsOpen = true;
	const keys = async () => ({
		version: 1,
		createdAt: "2026-10-01T15:00:00.000Z",
	});
	const serverInfo = async () => ({ features: { advancedProtection: true } });
	world.api = { protection: { keys }, platform: { serverInfo } } as never;
	const tree = await mount(wrap(<ProtectionScreen />));
	await flush();
	expect(json(tree)).toContain('"Finish"');
	expect(json(tree)).toContain("Off. Not finished.");
	expect(json(tree)).not.toContain('"Turn on"');
	mockIsOpen = false;
});

it("shows the state, sync, issues, export and turn off once protected", async () => {
	await protectionState.learn(scope, { protection: "ON" });
	const tree = await mount(wrap(<ProtectionScreen />));
	for (const words of [
		"Turn off",
		"Last sync",
		"Offline",
		"Sync issues",
		'"3"',
		"Export your data",
		"Off while protected",
		"Projects, even ones only you are in, and shared expenses stay visible",
	])
		expect(json(tree)).toContain(words);
	// Said once, over the list.
	expect(json(tree).split("Off while protected")).toHaveLength(2);
});

it("asks again whether the server takes a new key once the connection is back", async () => {
	const serverInfo = jest.fn(async () => ({
		features: { advancedProtection: true },
	}));
	world.api = { protection: {}, platform: { serverInfo } } as never;
	world.reachable = false;
	const { result, rerender } = await renderHook(() => useNewKey());
	await flush();
	expect(serverInfo).not.toHaveBeenCalled();
	expect(result.current.open).toBeUndefined();
	world.reachable = true;
	await rerender();
	await flush();
	expect(result.current.open).toBeDefined();
	// What it said stays while the connection is gone.
	world.reachable = false;
	await rerender();
	expect(result.current.open).toBeDefined();
});

it.each([
	["offers it", async () => ({ features: { advancedProtection: true } }), true],
	[
		"has it off",
		async () => ({ features: { advancedProtection: false } }),
		false,
	],
	["does not answer", async () => Promise.reject(new TypeError("x")), false],
])(
	"offers Make new key only while the server takes one: it %s",
	async (_, serverInfo, isOffered) => {
		await protectionState.learn(scope, { protection: "ON" });
		world.api = { protection: {}, platform: { serverInfo } } as never;
		const tree = await mount(wrap(<ProtectionScreen />));
		await flush();
		expect(json(tree)).toContain("Turn off");
		expect(json(tree).includes('"Make new key"')).toBe(isOffered);
	},
);

it("says when the recovery key that counts was made, so that an old file can be told", async () => {
	await protectionState.learn(scope, { protection: "ON" });
	const info = async () => ({ features: { advancedProtection: true } });
	const keys = jest.fn(async () => ({
		version: 1,
		createdAt: "2026-10-01T15:00:00.000Z",
		recoveryKeyCreatedAt: "2026-10-21T15:00:00.000Z",
	}));
	world.api = { protection: { keys }, platform: { serverInfo: info } } as never;
	const tree = await mount(wrap(<ProtectionScreen />));
	await flush();
	expect(json(tree)).toContain("Made Oct 21, 2026");
	// A server from before it says that.
	keys.mockResolvedValue({
		version: 1,
		createdAt: "2026-10-01T15:00:00.000Z",
	} as never);
	const older = await mount(wrap(<ProtectionScreen />));
	await flush();
	expect(json(older)).not.toContain("Made ");
});

it("says Syncing, and no time, while the phone is not known to be up to date", async () => {
	await protectionState.learn(scope, { protection: "ON" });
	const syncing = {
		...lifecycle,
		status: () => ({
			sync: "syncing",
			issues: 0,
			lastSyncedAt: "2026-12-24T10:00:00.000Z",
		}),
	} as unknown as ProtectionLifecycle;
	const tree = await mount(
		<ProtectionLifecycleContext.Provider value={syncing}>
			<ProtectionScreen />
		</ProtectionLifecycleContext.Provider>,
	);
	expect(json(tree)).toContain('"Syncing"');
	expect(json(tree)).not.toContain("Dec 24");
});

it("says that it checks, beside On and with the way to turn it off, while a turn-off that was sent is in doubt", async () => {
	await protectionState.learn(scope, { protection: "ON" });
	const checking = {
		...lifecycle,
		status: () => ({ sync: "confirming", issues: 0, lastSyncedAt: null }),
	} as unknown as ProtectionLifecycle;
	const tree = await mount(
		<ProtectionLifecycleContext.Provider value={checking}>
			<ProtectionScreen />
		</ProtectionLifecycleContext.Provider>,
	);
	for (const words of ['"On"', "Checking if protection is off", "Turn off"])
		expect(json(tree)).toContain(words);
});

describe("after a run that ended with nobody knowing", () => {
	const me = "doubt";
	const doubted = accountScope("https://example.test", me);
	const turnOn = jest.fn();
	const readMe = jest.fn();
	const wired = { ...lifecycle, turnOn } as unknown as ProtectionLifecycle;
	const under = (child: React.ReactElement) => (
		<ProtectionLifecycleContext.Provider value={wired}>
			{child}
		</ProtectionLifecycleContext.Provider>
	);
	/** Taps the last control of that name: the sheet is drawn after the page. */
	const tap = (tree: Tree, label: string) => {
		const node = tree.root
			.findAll(
				(n) =>
					(n.props.label === label || n.props.accessibilityLabel === label) &&
					typeof n.props.onPress === "function",
			)
			.at(-1) as TestNode;
		return act(async () => (node.props.onPress as () => void)());
	};

	/** The page with the run ended and its sheet still open. */
	async function ended(
		turn: (report: (p: unknown) => void) => Promise<unknown> = async () => ({
			ok: false,
			reason: "failed",
		}),
	) {
		world.me = { ...world.me, id: me };
		world.api = { protection: {}, platform: { me: readMe } } as never;
		await protectionState.turnedOff(doubted);
		protectionRun.keepOnly(null);
		protectionRun.keepOnly(doubted);
		turnOn.mockReset().mockImplementation(turn);
		readMe.mockReset().mockRejectedValue(new TypeError("No answer"));
		protectionRun.show(doubted, "on");
		const tree = await mount(under(<ProtectionScreen />));
		// This server cannot say which keys there are.
		await tap(tree, "Continue");
		const typed = tree.root.findAll(
			(n) => typeof n.props.onChangeText === "function",
		)[0];
		act(() =>
			(typed?.props.onChangeText as undefined | ((t: string) => void))?.(
				"right horse",
			),
		);
		await tap(tree, "Turn on");
		await flush();
		expect(turnOn).toHaveBeenCalledTimes(1);
		return tree;
	}
	/** What the page's own state row says. */
	const says = (tree: Tree) =>
		textOf(
			tree.root.findAll(
				(n) => n.props.title === "Advanced protection",
			)[0] as TestNode,
		);
	const NEITHER = /Off|^Advanced protectionOn|Turn o/;

	it("says neither On nor Off until a read asked for after the sheet closed answers", async () => {
		const tree = await ended();
		expect(says(tree)).not.toMatch(NEITHER);
		let answer!: (me: unknown) => void;
		readMe.mockReturnValueOnce(
			new Promise((resolve) => {
				answer = resolve;
			}),
		);
		const asked = readMe.mock.calls.length;
		await act(async () => protectionRun.close());
		expect(readMe).toHaveBeenCalledTimes(asked + 1);
		expect(says(tree)).not.toMatch(NEITHER);
		await act(async () => answer({ id: me, protection: "OFF" }));
		await flush();
		expect(says(tree)).toContain("Off");
	});

	it("asks nothing and says neither behind the open sheet of a switch whose answer was lost", async () => {
		const lost = async (report: (p: unknown) => void) => {
			report({ step: "finishing", done: 0, total: 1 });
			// The server still shows the state from before the switch.
			readMe.mockResolvedValue({ id: me, protection: "OFF" });
			return { ok: false, reason: "offline" };
		};
		const tree = await ended(lost);
		// The run's own read, and none by the page.
		expect(readMe).toHaveBeenCalledTimes(1);
		expect(says(tree)).not.toMatch(NEITHER);
		await act(async () => protectionRun.close());
		await flush();
		expect(says(tree)).toContain("Off");
	});

	it("says it could not confirm when that read has no answer, and Check again asks once more", async () => {
		const tree = await ended();
		await act(async () => protectionRun.close());
		await flush();
		expect(says(tree)).toContain(
			"We couldn't confirm whether protection is on.",
		);
		readMe.mockResolvedValue({ id: me, protection: "OFF" });
		await tap(tree, "Check again");
		await flush();
		expect(says(tree)).toContain("Off");
		expect(protectionRun.get(doubted)).toBeNull();
		expect(turnOn).toHaveBeenCalledTimes(1);
	});

	it("asks once more by itself when the connection is back", async () => {
		world.reachable = false;
		await ended();
		await act(async () => protectionRun.close());
		const tree = await mount(under(<Page />));
		await flush();
		expect(says(tree)).not.toMatch(NEITHER);
		readMe.mockResolvedValue({ id: me, protection: "OFF" });
		world.reachable = true;
		await act(async () => redraw());
		await flush();
		expect(says(tree)).toContain("Off");
	});

	/** What a server that is away answers with: nothing, or the proxy in front of it. */
	const AWAY: [string, () => Error][] = [
		["nothing", () => new TypeError("No answer")],
		["a 502", () => Object.assign(new Error("Bad gateway"), { status: 502 })],
	];

	it.each(AWAY)(
		"asks again by itself while the page is open and the server is away: %s",
		async (_, away) => {
			const tree = await ended();
			readMe.mockImplementation(async () => {
				throw away();
			});
			jest.useFakeTimers();
			try {
				await act(async () => protectionRun.close());
				await flush();
				const asked = readMe.mock.calls.length;
				await act(async () => jest.advanceTimersByTime(10_000));
				await flush();
				expect(readMe).toHaveBeenCalledTimes(asked + 1);
				expect(says(tree)).toContain("Check again");
				readMe.mockResolvedValue({ id: me, protection: "OFF" });
				await act(async () => jest.advanceTimersByTime(10_000));
				await flush();
				expect(says(tree)).toContain("Off");
				await act(async () => jest.advanceTimersByTime(60_000));
				expect(readMe).toHaveBeenCalledTimes(asked + 2);
			} finally {
				jest.useRealTimers();
			}
		},
	);

	it.each(AWAY)(
		"offers no new key while the server is away (%s), and does once it answers, though the doubt stays",
		async (_, away) => {
			const tree = await ended();
			readMe.mockImplementation(async () => {
				throw away();
			});
			const serverInfo = async () => ({
				features: { advancedProtection: true },
			});
			world.api = {
				protection: {},
				platform: { me: readMe, serverInfo },
			} as never;
			mayLand = "on";
			settle.mockResolvedValue("retry");
			await act(async () => protectionRun.close());
			await flush();
			expect(json(tree)).not.toContain('"Make new key"');
			readMe.mockResolvedValue({ id: me, protection: "OFF" });
			await tap(tree, "Check again");
			await flush();
			expect(says(tree)).not.toMatch(NEITHER);
			expect(json(tree)).toContain('"Make new key"');
		},
	);

	it.each([
		[
			"no answer",
			"Check again",
			async () => Promise.reject(new TypeError("x")),
		],
		[
			"a 502",
			"Check again",
			async () =>
				Promise.reject(Object.assign(new Error("x"), { status: 502 })),
		],
		[
			"ON, while it may still land",
			"Try again",
			async () => ({ id: me, protection: "ON" }),
		],
	])("of a lost turn-off with %s it offers: %s", async (_, offer, answer) => {
		const tree = await ended();
		await protectionState.learn(doubted, { protection: "ON" });
		mayLand = "off";
		settle.mockResolvedValue("password");
		readMe.mockImplementation(answer);
		await act(async () => {
			protectionRun.close();
			protectionRun.settle();
			protectionRun.recall(doubted, "off");
		});
		await flush();
		expect(says(tree)).toContain(offer);
	});

	it("gets out of a turn-on that may still land without turning on: the phone settles it by itself, or with Check again", async () => {
		const tree = await ended();
		mayLand = "on";
		readMe.mockResolvedValue({ id: me, protection: "OFF" });
		settle.mockResolvedValue("retry");
		await act(async () => protectionRun.close());
		await flush();
		expect(says(tree)).not.toMatch(NEITHER);
		settle.mockImplementation(async () => {
			mayLand = null;
			return "settled";
		});
		await tap(tree, "Check again");
		await flush();
		expect(says(tree)).toContain("Off");
		expect(turnOn).toHaveBeenCalledTimes(1);
	});

	it("of a lost turn-off Try again asks for the password", async () => {
		const tree = await ended();
		await protectionState.learn(doubted, { protection: "ON" });
		mayLand = "off";
		readMe.mockResolvedValue({ id: me, protection: "ON" });
		settle.mockResolvedValue("password");
		await act(async () => {
			protectionRun.close();
			protectionRun.settle();
			protectionRun.recall(doubted, "off");
		});
		await flush();
		await tap(tree, "Try again");
		expect(protectionRun.get(doubted)).toEqual({
			phase: "confirm",
			direction: "off",
		});
		expect(turnOn).toHaveBeenCalledTimes(1);
	});

	it("a lost turn-on that can't be settled yet is looked at again without a password", async () => {
		const tree = await ended();
		mayLand = "on";
		readMe.mockResolvedValue({ id: me, protection: "OFF" });
		settle.mockResolvedValue("retry");
		await act(async () => protectionRun.close());
		await flush();
		const asked = settle.mock.calls.length;
		expect(says(tree)).not.toContain("Try again");
		await tap(tree, "Check again");
		await flush();
		expect(settle).toHaveBeenCalledTimes(asked + 1);
		expect(says(tree)).toContain("Check again");
	});

	it("OFF settles nothing while the turn-on that was sent may still land, and does once it can not", async () => {
		const tree = await ended();
		mayLand = "on";
		readMe.mockResolvedValue({ id: me, protection: "OFF" });
		await act(async () => protectionRun.close());
		await flush();
		expect(says(tree)).not.toMatch(NEITHER);
		expect(protectionRun.getDoubt(doubted)).toEqual({ direction: "on" });
		const asked = readMe.mock.calls.length;
		// Told of something else, it asks nobody.
		await act(async () => {
			for (const tell of [...toTell]) tell();
		});
		await flush();
		expect(readMe).toHaveBeenCalledTimes(asked);
		mayLand = null;
		await act(async () => {
			for (const tell of [...toTell]) tell();
		});
		await flush();
		expect(readMe).toHaveBeenCalledTimes(asked + 1);
		expect(says(tree)).toContain("Off");
	});

	it("ON settles it, though the phone still has the commit noted", async () => {
		await ended();
		mayLand = "on";
		readMe.mockResolvedValue({ id: me, protection: "ON" });
		await act(async () => protectionRun.close());
		await flush();
		expect(protectionRun.getDoubt(doubted)).toBeNull();
	});

	it("is remembered after a restart: a turn-on that may still land is not called Off", async () => {
		const other = "restarted";
		const owner = accountScope("https://example.test", other);
		world.me = { ...world.me, id: other };
		readMe.mockReset().mockResolvedValue({ id: other, protection: "OFF" });
		world.api = { protection: {}, platform: { me: readMe } } as never;
		await protectionState.turnedOff(owner);
		protectionRun.keepOnly(null);
		protectionRun.keepOnly(owner);
		mayLand = "on";
		const tree = await mount(wrap(<ProtectionScreen />));
		await flush();
		expect(says(tree)).toContain(
			"We couldn't confirm whether protection is on.",
		);
	});

	it("keeps the export and the locked list after a turn-off nobody can confirm", async () => {
		const tree = await ended();
		await act(async () => protectionRun.close());
		await act(async () => protectionState.learn(doubted, { protection: "ON" }));
		await flush();
		expect(says(tree)).not.toMatch(NEITHER);
		expect(json(tree)).toContain('"Export your data"');
		expect(json(tree)).toContain('"Last sync"');
	});

	it("says neither on the Security row, which opens the page", async () => {
		await ended();
		await act(async () => protectionRun.close());
		await protectionState.learn(doubted, { protection: "ON" });
		const tree = await mount(under(<Row />));
		await flush();
		expect(says(tree)).toBe("Advanced protection");
	});
});

it("keeps the Security row for a protected account with no server answer", async () => {
	await protectionState.learn(scope, { protection: "ON" });
	world.api = undefined;
	const tree = await mount(wrap(<Row />));
	expect(json(tree)).toContain("Advanced protection");
	expect(json(tree)).toContain('"On"');
});
