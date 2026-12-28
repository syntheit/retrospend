import { type ReactElement, useState } from "react";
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
	type TestNode,
	type Tree,
	textOf,
	words,
	world,
} from "../../../../test/harness";
import { protectionRun } from "./run";
import { useProtectionRow } from "./useProtectionRow";

// The Security row's view states: hidden until the server says it offers
// protection (a flag that has not loaded, or is off, or fails to load, shows
// nothing), then loading, could not load with Try again, off, off with the
// email unverified, and not finished. A press opens the sheet that turns it on
// (turn-on-sheet.test.tsx), which goes on whatever the row says meanwhile.
jest.mock("@retrospend/api-contract", () =>
	jest.requireActual(
		"../../../../../../packages/api-contract/src/account/password-rules",
	),
);
jest.mock("@/crypto/native", () => ({ getPrimitives: jest.fn() }));
jest.mock("@/lib/secure-store", () => ({
	secureStore: {
		getItemAsync: async () => null,
		setItemAsync: async () => undefined,
	},
}));
jest.mock("@/auth/enable", () => ({}));
const mockSheet = jest.fn();
jest.mock("./TurnOnSheet", () => ({
	TurnOnSheet: (props: Record<string, unknown>) => {
		mockSheet(props);
		return null;
	},
}));
const mockOpenRoute = jest.fn();
jest.mock("@/layout/settingsPath", () => ({
	useOpenSettingsRoute: () => mockOpenRoute,
}));
jest.mock("@/ui/Glyph", () => ({ Glyph: () => null }));
const mockNewKeyCallbacks = { makeKey: jest.fn(), save: jest.fn() };
const mockNewKeyFactory = jest.fn(() => mockNewKeyCallbacks);
jest.mock("@/auth/new-key", () => ({
	phoneNewKeyCallbacks: (...a: unknown[]) =>
		(mockNewKeyFactory as (...a: unknown[]) => unknown)(...a),
}));
const mockNewKeySheet = jest.fn();
jest.mock("./NewKeySheet", () => ({
	NewKeySheet: (props: Record<string, unknown>) => {
		mockNewKeySheet(props);
		return null;
	},
}));

const DATE = "2026-12-24T10:00:00.000Z";
const mockMade = jest.fn();
const mockIsOpen = jest.fn();
jest.mock("@/protection/made-keys", () => ({
	madeSetOf: (...a: unknown[]) => mockMade(...a),
	isSetupOpen: (...a: unknown[]) => mockIsOpen(...a),
}));

type Answer<T> = () => Promise<T>;
function setApi(over: {
	info?: Answer<{
		features: { advancedProtection: boolean; sendsEmail?: boolean };
	}>;
	keys?: Answer<unknown>;
}) {
	world.api = {
		platform: {
			serverInfo:
				over.info ?? (async () => ({ features: { advancedProtection: true } })),
		},
		protection: {
			keys: over.keys ?? (async () => ({ version: 1, createdAt: DATE })),
		},
	} as never;
}
const missing = () => Object.assign(new Error("x"), { status: 404 });

function Probe(): ReactElement {
	const { row, sheet } = useProtectionRow();
	return (
		<>
			{row}
			{sheet}
		</>
	);
}

/** The pressable whose words are `label`. */
const button = (tree: Tree, label: string) =>
	tree.root.findAll(
		(n) =>
			typeof n.props.onPress === "function" &&
			n.props.accessibilityRole === "button" &&
			textOf(n).startsWith(label),
	)[0];

const tap = (node: TestNode | undefined) => {
	if (!node) throw new Error("nothing to press");
	(node.props.onPress as () => void)();
};

const unsettled = jest.fn();
const settle = jest.fn();
const toTell = new Set<() => void>();
const scope = accountScope("https://example.test", "me1");
const lifecycle = {
	unsettled: () => unsettled(),
	settle: () => settle(),
	subscribe: (tell: () => void) => {
		toTell.add(tell);
		return () => toTell.delete(tell);
	},
} as unknown as ProtectionLifecycle;
const wired = (child: ReactElement) => (
	<ProtectionLifecycleContext.Provider value={lifecycle}>
		{child}
	</ProtectionLifecycleContext.Provider>
);
async function show(): Promise<Tree> {
	const tree = await mount(wired(<Probe />));
	await flush();
	return tree;
}
/** What the sheet is told, and whose it is. */
const told = () => mockSheet.mock.lastCall?.[0];
const isAsked = () => ({
	run: protectionRun.get(scope),
	host: protectionRun.getHost(),
});
const ASKED = { run: { phase: "confirm", direction: "on" }, host: "security" };

const setMe = (over: Record<string, unknown> = {}) => {
	world.me = {
		...world.me,
		email: "ana@example.com",
		emailVerified: true,
		twoFactorEnabled: false,
		...over,
	} as never;
};

beforeEach(() => {
	mockSheet.mockClear();
	mockNewKeySheet.mockClear();
	mockNewKeyFactory.mockClear();
	mockMade.mockReset().mockResolvedValue({ publicKey: "A", createdAt: DATE });
	mockIsOpen.mockReset().mockResolvedValue(true);
	mockOpenRoute.mockClear();
	protectionRun.keepOnly(null);
	protectionRun.keepOnly(scope);
	unsettled.mockReset().mockResolvedValue(null);
	settle.mockReset().mockResolvedValue("settled");
	setMe();
});

describe("the Advanced protection row", () => {
	it("shows nothing when the server does not offer it", async () => {
		setApi({ info: async () => ({ features: { advancedProtection: false } }) });
		const tree = await show();
		expect(words(tree)).toBe("");
		expect(told()).toMatchObject({ read: { status: "hidden" } });
	});

	it("shows nothing when the flags cannot be read", async () => {
		setApi({
			info: async () => {
				throw new Error("offline");
			},
		});
		expect(words(await show())).toBe("");
	});

	it("shows nothing before the flags have answered", async () => {
		setApi({ info: () => new Promise(() => {}) });
		expect(words(await mount(wired(<Probe />)))).toBe("");
	});

	it("shows nothing without an api", async () => {
		world.api = undefined;
		expect(words(await show())).toBe("");
	});

	it("shows a skeleton while the keys status loads, with no words about keys", async () => {
		setApi({ keys: () => new Promise(() => {}) });
		const text = words(await show());
		expect(text).toContain("Advanced protection");
		expect(text).not.toContain("Turn on");
		expect(text).not.toContain("Not finished.");
	});

	it("is there once the server answers, though the phone never lost its network", async () => {
		protectionState.unheard(scope);
		let isAway = true;
		setApi({
			info: async () => {
				if (isAway) throw new TypeError("No answer");
				return { features: { advancedProtection: true } };
			},
		});
		const tree = await show();
		expect(words(tree)).toBe("");
		isAway = false;
		await act(async () => {
			await protectionState.learn(scope, { protection: "OFF" });
		});
		await flush();
		expect(words(tree)).toContain("Not finished.");
	});

	it("is there once a server that was away behind its proxy is back, with nobody else asking", async () => {
		jest.useFakeTimers();
		try {
			let isAway = true;
			setApi({
				info: async () => {
					if (isAway)
						throw Object.assign(new Error("Bad gateway"), { status: 502 });
					return { features: { advancedProtection: true } };
				},
			});
			const tree = await show();
			await act(async () => jest.advanceTimersByTime(10_000));
			expect(words(tree)).toBe("");
			isAway = false;
			await act(async () => jest.advanceTimersByTime(10_000));
			await flush();
			expect(words(tree)).toContain("Not finished.");
		} finally {
			jest.useRealTimers();
		}
	});

	it("is there once the network is back", async () => {
		world.reachable = false;
		setApi({
			info: async () => {
				if (!world.reachable) throw new TypeError("No answer");
				return { features: { advancedProtection: true } };
			},
		});
		let redraw = () => {};
		function Again() {
			const [, set] = useState(0);
			redraw = () => set((n) => n + 1);
			return <Probe />;
		}
		const tree = await mount(wired(<Again />));
		expect(words(tree)).toBe("");
		world.reachable = true;
		await act(async () => redraw());
		await flush();
		expect(words(tree)).toContain("Not finished.");
	});

	it("keeps what it read, and the sheet over it, when the server comes and goes", async () => {
		await protectionState.learn(scope, { protection: "OFF" });
		let isAway = false;
		setApi({
			info: async () => {
				if (isAway) throw new TypeError("No answer");
				return { features: { advancedProtection: true } };
			},
			keys: async () => {
				throw missing();
			},
		});
		const tree = await show();
		act(() => tap(button(tree, "Advanced protection")));
		isAway = true;
		await act(async () => {
			protectionState.unheard(scope);
		});
		await act(async () => {
			await protectionState.learn(scope, { protection: "OFF" });
		});
		await flush();
		expect(words(tree)).toContain("Turn on");
		expect(isAsked()).toEqual(ASKED);
	});

	it("says it could not load and offers Try again, which asks again", async () => {
		let fail = true;
		setApi({
			keys: async () => {
				if (fail) throw Object.assign(new Error("x"), { status: 500 });
				throw missing();
			},
		});
		const tree = await show();
		expect(words(tree)).toContain("Couldn't load");
		fail = false;
		await act(async () => tap(button(tree, "Try again")));
		expect(words(tree)).toContain("Turn on");
	});

	it("is Off with Turn on for an account without keys, and Turn on opens the sheet", async () => {
		setApi({
			keys: async () => {
				throw missing();
			},
		});
		const tree = await show();
		const text = words(tree);
		expect(text).toContain("Off");
		expect(text).toContain("Turn on");
		act(() => tap(button(tree, "Advanced protection")));
		expect(isAsked()).toEqual(ASKED);
		expect(told()).toMatchObject({
			host: "security",
			read: { status: "none", isRead: true },
		});
	});

	it("gives the reason and no Turn on when the email is not verified", async () => {
		setMe({ emailVerified: false });
		setApi({
			keys: async () => {
				throw missing();
			},
		});
		const text = words(await show());
		expect(text).toContain("Verify your email first");
		expect(text).not.toContain("Turn on");
	});

	it("points to an admin when the server sends no email that could verify it", async () => {
		setMe({ emailVerified: false });
		setApi({
			info: async () => ({
				features: { advancedProtection: true, sendsEmail: false },
			}),
			keys: async () => {
				throw missing();
			},
		});
		const text = words(await show());
		expect(text).toContain("Ask an admin to verify your email");
		expect(text).not.toContain("Verify your email first");
	});

	it("says that a set was saved and never turned on with, and Finish opens the sheet", async () => {
		setApi({});
		const tree = await show();
		expect(words(tree)).toContain("Off. Not finished.");
		expect(words(tree)).toContain("Finish");
		act(() => tap(button(tree, "Advanced protection")));
		expect(isAsked()).toEqual(ASKED);
	});

	it("is plain Off for keys that protection was on with", async () => {
		mockIsOpen.mockResolvedValue(false);
		setApi({});
		const text = words(await show());
		expect(text).toContain("Turn on");
		expect(text).not.toContain("Not finished");
	});

	it("hands the sheet the way to another recovery key, for this account", async () => {
		setApi({});
		await show();
		const props = () => mockNewKeySheet.mock.calls.at(-1)?.[0];
		expect(props()).toMatchObject({
			visible: false,
			account: "ana@example.com",
		});
		expect(mockNewKeyFactory).toHaveBeenCalledWith(
			// The keys it opens go to the phone's holder.
			expect.objectContaining({ userId: "me1", adopt: expect.any(Function) }),
			expect.anything(),
		);
		act(() => told()?.onMakeKey());
		expect(props()?.visible).toBe(true);
		act(() => (props()?.onClose as (() => void) | undefined)?.());
		expect(props()?.visible).toBe(false);
	});

	it("offers nothing without the wiring", async () => {
		setApi({});
		const tree = await mount(<Probe />);
		await flush();
		expect(words(tree)).toBe("");
	});

	it("keeps the sheet while protection comes on under it", async () => {
		setApi({});
		const tree = await show();
		act(() => tap(button(tree, "Advanced protection")));
		mockSheet.mockClear();
		await act(async () => {
			await protectionState.learn(scope, { protection: "ON" });
		});
		expect(words(tree)).toContain("On");
		expect(told()).toMatchObject({ host: "security" });
		expect(isAsked()).toEqual(ASKED);
		await protectionState.turnedOff(scope);
	});
});

describe("keys that this phone did not make", () => {
	it.each([
		["has no record of making any", async () => null],
		[
			"made another set",
			async () => ({ publicKey: "A", createdAt: "2026-12-20T10:00:00.000Z" }),
		],
	])(
		"are never called ready when it %s: it offers to make new ones",
		async (_, answer) => {
			mockMade.mockImplementation(answer);
			setApi({});
			const tree = await show();
			const text = words(tree);
			expect(text).not.toContain("Not finished.");
			expect(text).toContain("Make new keys on this phone");
			expect(text).toContain("Turn on");
			act(() => tap(button(tree, "Advanced protection")));
			expect(told()).toMatchObject({ read: { status: "foreign" } });
			expect(isAsked()).toEqual(ASKED);
			expect(mockMade).toHaveBeenCalledWith({
				baseUrl: "https://example.test",
				userId: "me1",
			});
		},
	);

	it("says it could not load when the record can't be read", async () => {
		mockMade.mockRejectedValue(new Error("locked"));
		setApi({});
		const text = words(await show());
		expect(text).toContain("Couldn't load");
		expect(text).not.toContain("Not finished.");
	});
});

describe("the row with the wiring in place", () => {
	describe("after a restart with a turn-on that may still land", () => {
		const me = async () => ({ id: "me1", protection: "OFF" });
		const withMe = (over: Parameters<typeof setApi>[0]) => {
			setApi(over);
			Object.assign((world.api as never as { platform: object }).platform, {
				me,
			});
		};
		it("never says Off nor offers to turn on, and opens the page", async () => {
			withMe({});
			settle.mockResolvedValue("password");
			unsettled.mockResolvedValue("on");
			const tree = await show();
			expect(words(tree)).toBe("Advanced protection");
			act(() => tap(button(tree, "Advanced protection")));
			expect(mockOpenRoute).toHaveBeenCalledWith("protection");
		});

		it("says neither before the phone has looked, and looks again when it could not", async () => {
			withMe({});
			unsettled.mockRejectedValueOnce(new Error("Nobody is signed in"));
			const tree = await show();
			expect(words(tree)).toBe("Advanced protection");
			await act(async () => {
				for (const tell of [...toTell]) tell();
			});
			await flush();
			expect(words(tree)).toContain("Not finished.");
		});

		it.each([
			[
				"gone",
				async () => {
					throw missing();
				},
				"Turn on",
			],
			[
				"another phone's",
				async () => ({ version: 1, createdAt: "2026-12-26T10:00:00.000Z" }),
				"Make new keys on this phone",
			],
		])(
			"settles it by itself where the keys are %s, and the setup is there again",
			async (_, keys, offer) => {
				withMe({ keys });
				unsettled.mockResolvedValue("on");
				settle.mockImplementation(async () => {
					unsettled.mockResolvedValue(null);
					return "settled";
				});
				const tree = await show();
				await flush();
				expect(words(tree)).toContain(offer);
				act(() => tap(button(tree, "Advanced protection")));
				expect(isAsked()).toEqual(ASKED);
			},
		);
	});
});
