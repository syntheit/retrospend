import "./harness";
import type { RetrospendClient } from "@retrospend/api-client";
import type { Issue } from "@retrospend/device-server";
import type { ReactElement, ReactNode } from "react";
import { accountScope } from "@/data/scope";
import { BudgetBody } from "@/features/budget/BudgetBody";
import { EntryComposer } from "@/features/entry/EntryComposer";
import { ProtectionScreen } from "@/features/settings/protection/ProtectionScreen";
import {
	type ProtectionLifecycle,
	ProtectionLifecycleContext,
} from "@/protection/lifecycle-context";
import { protectionState } from "@/protection/state";
import ActivityScreen from "../app/(tabs)/activity/index";
import HomeScreen from "../app/(tabs)/home/index";
import {
	act,
	find,
	flush,
	mount,
	pressAsync,
	type Tree,
	words,
	world,
} from "./harness";

// What is listed of the vault itself, on every screen that has the list: one row,
// called by its own line, with each action once, and no second line on the screen
// that says the same.

jest.mock("expo-router", () => ({
	router: { push: () => undefined },
	useFocusEffect: () => undefined,
	useLocalSearchParams: () => ({}),
	usePathname: () => "/home",
}));
jest.mock("@/lib/secure-store", () => ({
	secureStore: {
		getItemAsync: async () => null,
		setItemAsync: async () => undefined,
	},
}));
type Buttons = { text: string; onPress?: () => void }[];
const mockAlert = jest.fn(
	(_title: string, _message: string | undefined, _buttons: Buttons) =>
		undefined,
);
jest.mock("@/ui/alert", () => ({
	showAlert: (...given: Parameters<typeof mockAlert>) => mockAlert(...given),
}));
let mockSave = async (): Promise<boolean | null> => true;
jest.mock("@/lib/share", () => ({ saveFile: () => mockSave() }));
jest.mock("expo-file-system", () => require("./fileSystem"));
jest.mock("@/ui/LoadingIndicator", () => ({
	LoadingIndicator: () => "(loading)",
}));
jest.mock("@/ui/Sheet", () => require("./native").sheetMock);
jest.mock("@/ui/Menu", () => require("./native").menuMock);
jest.mock("@/ui/Button", () => require("./native").buttonMock);
jest.mock("@/ui/Segmented", () => require("./native").segmentedMock);
jest.mock("@/ui/PickerSheet", () => require("./native").pickerSheetMock);
jest.mock("@/ui/CurrencyPicker", () => require("./native").currencyPickerMock);
jest.mock(
	"@/features/entry/CategoryPicker",
	() => require("./native").categoryPickerMock,
);
jest.mock("@/ui/Glyph", () => ({ Glyph: () => null }));
jest.mock("@/ui/Screen", () => ({
	Screen: ({ children }: { children: ReactNode }) => children,
	useAddInset: () => 0,
}));
jest.mock("@/ui/EmptyState", () => ({ EmptyState: () => null }));

// Home and Activity, without what is above and below the list.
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
jest.mock("@/features/home/Glance", () => ({ Glance: () => null }));
jest.mock("@/features/home/NeedsYou", () => ({ NeedsYou: () => null }));
jest.mock("@/features/notifications/useUnreadCount", () => ({
	useUnreadNotifications: () => 0,
}));
jest.mock("@/features/read/useCachedRead", () => {
	const data = {
		glance: { today: "2026-12-26" },
		recent: { items: [] },
		needs: {},
	};
	const state = { status: "ready", refreshing: false, staleSince: null, data };
	return { useCachedRead: () => ({ state, reload: async () => {} }) };
});
jest.mock("@/lib/converter-pref", () => ({ useShowConverter: () => false }));
jest.mock("@/features/activity/ActivityFilters", () => ({
	ActivityFilters: () => null,
}));
jest.mock("@/features/activity/ActivitySegments", () => ({
	ActivitySegments: () => null,
}));
jest.mock("@/features/activity/BulkControls", () => ({
	BulkControls: () => null,
}));
jest.mock("@/features/activity/EntryView", () => ({ EntryDetail: () => null }));
jest.mock("@/features/activity/linkedEntry", () => ({
	useLinkedEntry: () => ({ link: null, release: () => undefined }),
}));
jest.mock("@/features/activity/useActivity", () => ({
	useActivity: () => ({
		state: { status: "error" },
		reload: () => undefined,
		loadMore: () => undefined,
		loadingMore: false,
	}),
}));
jest.mock("@/features/activity/useBulkActions", () => ({
	useBulkActions: () => ({}),
}));
jest.mock("@/features/activity/useRowRecurring", () => ({
	useRowRecurring: () => ({}),
}));
jest.mock("@/features/recurring/RecurringView", () => ({
	RecurringView: () => null,
}));

// Budget, without its figures.
jest.mock("@/features/budget/BudgetHero", () => ({ BudgetHero: () => null }));
jest.mock("@/features/budget/BudgetNotice", () => ({
	BudgetNotice: () => null,
}));
jest.mock("@/features/budget/DebtHero", () => ({ DebtHero: () => null }));
jest.mock("@/features/budget/EnvelopeRow", () => ({
	ColumnTitles: () => null,
}));
jest.mock("@/features/budget/GroupSection", () => ({ GroupList: () => null }));
jest.mock("@/features/budget/MonthBar", () => ({ MonthBar: () => null }));
jest.mock("@/features/budget/PlanSummary", () => ({ PlanSummary: () => null }));

// The protection page, without its sheets.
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
jest.mock("@/protection/made-keys", () => ({
	madeSetOf: async () => null,
	isSetupOpen: async () => false,
}));
jest.mock("@/features/settings/protection/NewKeySheet", () => ({
	NewKeySheet: () => null,
}));

const HEAD = { id: "head", isHead: true } as const;
const mark = {
	...{ id: "head", kind: "unproven", discarding: "refused", mayLeave: true },
} as Issue;
const heldBack = {
	...{ ...HEAD, kind: "withheld", discarding: "refused", mayLeave: true },
} as Issue;
const forked = {
	...{ ...HEAD, kind: "forked", discarding: "takes_servers", mayLeave: true },
} as Issue;

const damaged = { ...HEAD, kind: "altered", discarding: "refused" } as Issue;

const LOST = "Some records may be lost. We can't tell how many.";
const HELD = "The server is holding back a record, or sent an old copy of one.";
const OTHER = "The server has a different copy of this record.";
const CHANGED = "This record was changed outside your devices.";
const NOTE = "Some records may be missing here.";
const [RETRY, EXPORT, LEAVE, DISCARD] = [
	"Try again",
	"Export your data",
	"Turn off without the lost records",
	"Discard",
];

const exportData = jest.fn();
function lifecycleOf(issues: Issue[], isPartial = true) {
	return {
		issues: async () => issues,
		isPartial: async () => isPartial,
		exportData: () => exportData(),
		turnOffWithout: async () => ({ ok: true }),
		unsettled: async () => null,
		settle: async () => "settled",
		status: () => ({ sync: "ok", issues: issues.length, lastSyncedAt: null }),
		subscribe: () => () => undefined,
	} as unknown as ProtectionLifecycle;
}

const page = <T,>(items: T[]) => ({ items, nextCursor: null });
/** What the composer asks for before it can be drawn. */
const api = {
	categories: { list: async () => page([]) },
	people: { list: async () => ({ people: [] }) },
	currencies: {
		list: async () => page([{ code: "ARS", rateTypes: ["official"] }]),
	},
	budget: {
		verdict: async () => ({ style: "FLEX" }),
		month: async () => ({ groups: [] }),
	},
	entry: { catalog: async () => ({ places: [] }) },
	projects: { list: async () => ({ items: [] }) },
	expenses: { list: async () => page([]) },
} as unknown as RetrospendClient;

const budget = {
	month: { key: 202612 },
	book: { style: "FLEX" },
	groups: [],
} as never;
const SCREENS: Record<string, () => ReactElement> = {
	"the protection page": () => <ProtectionScreen />,
	Budget: () => (
		<BudgetBody
			bounds={{} as never}
			data={budget}
			kind="closed"
			onOpen={() => undefined}
			onSelectMonth={() => undefined}
			payoff={null}
			stale={null}
			wide={false}
		/>
	),
	Home: () => <HomeScreen />,
	Activity: () => <ActivityScreen />,
	"the composer": () => <EntryComposer onDone={() => undefined} surface />,
};

async function shown(screen: string, lifecycle: ProtectionLifecycle) {
	world.api = api;
	const tree = await mount(
		<ProtectionLifecycleContext.Provider value={lifecycle}>
			{SCREENS[screen]?.()}
		</ProtectionLifecycleContext.Provider>,
	);
	for (let n = 0; n < 4; n++) await flush();
	return tree;
}
const times = (tree: Tree, line: string) => words(tree).split(line).length - 1;
/** The labels of the row's actions, in order: each ends in what the row is called. */
const actionsIn = (tree: Tree, name: string) => [
	...new Set(
		find(tree, (p) => typeof p.onPress === "function")
			.map((n) => String(n.props.accessibilityLabel))
			.filter((label) => label.endsWith(`, ${name}`))
			.map((label) => label.slice(0, -name.length - 2)),
	),
];

beforeEach(async () => {
	mockAlert.mockClear();
	mockSave = async () => true;
	exportData.mockReset().mockResolvedValue({ uri: "file:///copy.zip" });
	await protectionState.learn(accountScope("https://example.test", "me1"), {
		protection: "ON",
	});
});

const PAGES = ["the protection page", "Budget", "Home", "Activity"];
type Case = [string, Issue[], string, string[], string[]];
/** What is listed, what the row is called, what else it says, and its actions. */
const CASES: Case[] = [
	["marked", [mark], LOST, [], [EXPORT, LEAVE]],
	["held back", [heldBack], HELD, [], [RETRY, EXPORT, LEAVE]],
	["forked", [forked], OTHER, [LOST], [RETRY, EXPORT, LEAVE, DISCARD]],
	["marked and held back", [heldBack, mark], HELD, [], [RETRY, EXPORT, LEAVE]],
	[
		"marked and forked",
		[mark, forked],
		OTHER,
		[LOST],
		[RETRY, EXPORT, LEAVE, DISCARD],
	],
	// The ways out are the mark's: they stay when the row is the other one's.
	[
		"marked and damaged",
		[damaged, mark],
		CHANGED,
		[LOST],
		[RETRY, EXPORT, LEAVE],
	],
];

describe.each(PAGES)("%s", (screen) => {
	it.each(CASES)(
		"lists a vault that is %s in one row, called by its line",
		async (_, issues, name, also, actions) => {
			const tree = await shown(screen, lifecycleOf(issues));
			for (const line of [LOST, HELD, OTHER, CHANGED])
				expect([line, times(tree, line)]).toEqual([
					line,
					line === name || also.includes(line) ? 1 : 0,
				]);
			expect(actionsIn(tree, name)).toEqual(actions);
			expect(times(tree, NOTE)).toBe(0);
			expect(times(tree, "A record")).toBe(0);
			expect(
				find(tree, (p) => /A record/.test(`${p.accessibilityLabel}`)),
			).toEqual([]);
		},
	);

	it("keeps the note where the list has no row of the vault", async () => {
		const other = { id: "r", kind: "missing", discarding: "refused" } as Issue;
		const tree = await shown(screen, lifecycleOf([other]));
		expect(times(tree, NOTE)).toBe(1);
		expect(actionsIn(tree, "A record")).toEqual([RETRY]);
	});
});

it("the page counts as many issues as the list has rows", async () => {
	const other = { id: "r", kind: "missing", discarding: "refused" } as Issue;
	const tree = await shown(
		"the protection page",
		lifecycleOf([heldBack, other, mark]),
	);
	expect(words(tree)).toMatch(/Sync issues 2\b/);
});

it("an older or forked vault that can't be left still says that records may be missing, when they may", async () => {
	const old = { ...HEAD, kind: "older", discarding: "takes_servers" } as Issue;
	const line = "The server sent an older version of this record.";
	const some = await shown("Budget", lifecycleOf([old]));
	expect(actionsIn(some, line)).toEqual([RETRY, DISCARD]);
	expect([times(some, LOST), times(some, NOTE)]).toEqual([1, 0]);
	const none = await shown("Budget", lifecycleOf([old], false));
	expect([times(none, line), times(none, LOST)]).toEqual([1, 0]);
});

describe("the composer", () => {
	it("does not list the mark, which nobody can settle there", async () => {
		const tree = await shown("the composer", lifecycleOf([mark]));
		expect(times(tree, "Couldn't sync")).toBe(0);
		expect(times(tree, LOST)).toBe(0);
		// As before: what is shown may lack some.
		expect(times(tree, NOTE)).toBe(1);
	});

	it.each<Case>([
		["held back", [heldBack], HELD, [], [RETRY, EXPORT]],
		["marked and held back", [mark, heldBack], HELD, [], [RETRY, EXPORT]],
		["forked", [forked], OTHER, [LOST], [RETRY, EXPORT, DISCARD]],
	])(
		"lists a vault that is %s in one row, with the export",
		async (_, issues, name, also, actions) => {
			const tree = await shown("the composer", lifecycleOf(issues));
			expect(times(tree, name)).toBe(1);
			expect(times(tree, LOST)).toBe(also.length);
			expect(actionsIn(tree, name)).toEqual(actions);
			expect(times(tree, NOTE)).toBe(0);
		},
	);

	/** Taps the export of the row and answers the question. */
	async function exportFrom(tree: Tree) {
		mockAlert.mockClear();
		await pressAsync(tree, `${EXPORT}, ${HELD}`);
		const [, , buttons] = mockAlert.mock.calls[0] ?? [];
		await act(async () => buttons?.at(-1)?.onPress?.());
		await flush();
	}

	it("says in the row how the export ended, as the app's toast is under the sheet", async () => {
		const tree = await shown("the composer", lifecycleOf([heldBack]));
		exportData.mockRejectedValueOnce(new Error("no space left"));
		await exportFrom(tree);
		expect(times(tree, "Couldn't export.")).toBe(1);
		expect(world.toast.show).not.toHaveBeenCalled();
		// The next one starts without the end of the last. A share sheet says nothing.
		mockSave = async () => null;
		await exportFrom(tree);
		expect(times(tree, "Couldn't export.")).toBe(0);
		mockSave = async () => true;
		await exportFrom(tree);
		expect(times(tree, "Data exported")).toBe(1);
	});

	it("an export that ends after the composer closed is said by the app", async () => {
		const tree = await shown("the composer", lifecycleOf([heldBack]));
		let fail: (error: Error) => void = () => undefined;
		exportData.mockImplementationOnce(
			() =>
				new Promise((_, reject) => {
					fail = reject;
				}),
		);
		await exportFrom(tree);
		await act(async () => tree.unmount());
		await act(async () => fail(new Error("no space left")));
		expect(world.toast.show).toHaveBeenCalledWith({
			message: "Couldn't export.",
		});
	});
});

it("one export at a time: while one is made no other can start, and its own button shows it", async () => {
	const tree = await shown("the protection page", lifecycleOf([heldBack]));
	const row = `${EXPORT}, ${HELD}`;
	const isOff = () =>
		find(tree, (p) => p.accessibilityLabel === row && "onPress" in p)[0]?.props
			.disabled;
	const pageRow = () =>
		find(tree, (p) => p.title === EXPORT && "disabled" in p)[0]?.props as {
			onPress: () => void;
			disabled: boolean;
		};
	let end: (made: { uri: string }) => void = () => undefined;
	exportData.mockImplementation(
		() =>
			new Promise((done) => {
				end = done;
			}),
	);
	// Both are asked about in the same moment.
	await pressAsync(tree, row);
	await act(async () => pageRow().onPress());
	expect(mockAlert).toHaveBeenCalledTimes(2);
	for (const [, , buttons] of [...mockAlert.mock.calls])
		await act(async () => buttons.at(-1)?.onPress?.());
	expect(exportData).toHaveBeenCalledTimes(1);
	expect(isOff()).toBe(true);
	expect(pageRow().disabled).toBe(true);
	expect(times(tree, "(loading)")).toBe(1);
	await act(async () => pageRow().onPress());
	expect(mockAlert).toHaveBeenCalledTimes(2);
	await act(async () => end({ uri: "file:///copy.zip" }));
	await flush();
	expect(times(tree, "(loading)")).toBe(0);
	expect(isOff()).toBe(false);
	expect(pageRow().disabled).toBe(false);
	// The other way round.
	await act(async () => pageRow().onPress());
	await act(async () => mockAlert.mock.lastCall?.[2].at(-1)?.onPress?.());
	expect(exportData).toHaveBeenCalledTimes(2);
	expect(isOff()).toBe(true);
	expect(times(tree, "(loading)")).toBe(1);
	await act(async () => end({ uri: "file:///copy.zip" }));
});
