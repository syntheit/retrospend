import "../../../test/harness";
import type { ReactNode } from "react";
import { EntryDetail, EntryView } from "@/features/activity/EntryView";
import { CurrenciesScreen } from "@/features/currencies/CurrenciesScreen";
import { InsightsScreen } from "@/features/insights/InsightsScreen";
import { RecurringView } from "@/features/recurring/RecurringView";
import { SearchScreen } from "@/features/search/SearchScreen";
import { CategoriesScreen } from "@/features/settings/categories/CategoriesScreen";
import { AccountView } from "@/features/wealth/AccountView";
import { WealthView } from "@/features/wealth/WealthView";
import {
	type ProtectionLifecycle,
	ProtectionLifecycleContext,
} from "@/protection/lifecycle-context";
import { flush, mount, words } from "../../../test/harness";

// Every screen made from the phone's own rows says when records may be missing,
// also before its figures are there or when what was asked for is not.

let mockRow: "missing" | "error" = "missing";
/** The rate table and the categories: still loading, or there and empty. */
let mockReady = false;
const mockState = (data: unknown) => ({
	state: mockReady
		? { status: "ready", data, staleSince: null }
		: { status: "loading" },
	reload: async () => undefined,
});
jest.mock("@/features/currencies/useCurrencies", () => ({
	useRateTable: () => mockState({ home: "ARS", rows: [] }),
	useFavorite: () => ({ setFavorite: () => undefined, pending: new Set() }),
	useConvert: () => ({}),
}));
jest.mock("@/features/settings/useSettings", () => ({
	useCategories: () => mockState([]),
}));
jest.mock("@/features/settings/categories/deviceList", () => ({
	useDeviceCategories: (data: unknown) => data,
}));
jest.mock("@/features/settings/categories/useCategoryDevice", () => ({
	useCategoryDevice: () => null,
	useCategoryEnd: () => () => undefined,
}));
jest.mock("@/ui/AddButton", () => ({ AddButton: () => null }));
jest.mock("@/ui/TopBarAction", () => ({ TopBarAction: () => null }));
jest.mock("@/features/entry/AddEntryProvider", () => ({
	useAddEntry: () => ({ open: () => undefined }),
	useOptionalAddEntry: () => null,
}));
jest.mock("@/auth/server-connection", () => ({
	useServerConnection: () => ({}),
	useServerBaseUrl: () => "https://example.test",
}));
jest.mock("@/features/activity/useEntryDetail", () => ({
	useEntryDetail: () => ({ personal: null, shared: null, staleSince: null }),
}));
jest.mock("@/features/activity/EntryActions", () => ({
	useEntryActions: () => ({ menu: [], sheets: null }),
}));
jest.mock("@/features/activity/EntryHead", () => ({ EntryHead: () => null }));
jest.mock("@/features/activity/EntryFacts", () => ({ EntryFacts: () => null }));
jest.mock("@/ui/DetailActions", () => ({ DetailActions: () => null }));
jest.mock("@/ui/PaneBar", () => ({ PaneBar: () => null }));
jest.mock("@/features/activity/useEntryRow", () => ({
	useEntryRow: () => ({ state: { status: mockRow }, reload: () => undefined }),
}));
jest.mock("@/features/activity/usePending", () => ({
	usePendingFeed: () => ({ rows: [], loaded: true }),
}));
jest.mock("@/features/read/useCachedRead", () => ({
	useCachedRead: () => ({
		state: { status: "loading" },
		reload: async () => undefined,
	}),
}));
jest.mock("expo-router", () => ({
	Stack: { Screen: () => null },
	router: { push: () => undefined, navigate: () => undefined },
	useRouter: () => ({ push: () => undefined }),
	useLocalSearchParams: () => ({}),
	useFocusEffect: (run: () => void) => require("react").useEffect(run, [run]),
	usePathname: () => "/",
}));
jest.mock("@/ui/Screen", () => ({
	Screen: ({ children }: { children: ReactNode }) => children,
	ScreenList: ({ ListHeaderComponent }: { ListHeaderComponent: ReactNode }) =>
		ListHeaderComponent,
}));

const LINE = "Some records may be missing here.";
const lifecycle = {
	isPartial: async () => true,
	subscribe: () => () => undefined,
} as unknown as ProtectionLifecycle;
const said = async (screen: ReactNode) => {
	const tree = await mount(
		<ProtectionLifecycleContext.Provider value={lifecycle}>
			{screen}
		</ProtectionLifecycleContext.Provider>,
	);
	await flush();
	return words(tree);
};

it.each([
	["Insights", () => <InsightsScreen />],
	["Recurring", () => <RecurringView />],
	["Search", () => <SearchScreen />],
	["Currencies", () => <CurrenciesScreen />],
	["Categories", () => <CategoriesScreen />],
	["Wealth", () => <WealthView />],
	["one account", () => <AccountView id="a" />],
	[
		"an entry that is gone",
		() => <EntryDetail id="e" placeholder={null} titled />,
	],
])("%s", async (_, Shown) => {
	expect(await said(<Shown />)).toContain(LINE);
});

it("an entry that could not be read", async () => {
	mockRow = "error";
	expect(
		await said(<EntryDetail id="e" placeholder={null} titled />),
	).toContain(LINE);
});

it.each([
	["Currencies", () => <CurrenciesScreen />],
	["Categories", () => <CategoriesScreen />],
	[
		"an entry",
		() => <EntryView item={{ id: "e", kind: "expense" } as never} titled />,
	],
])("%s, with its figures there", async (_, Shown) => {
	mockReady = true;
	expect(await said(<Shown />)).toContain(LINE);
});

const expense = { id: "e", kind: "expense", source: "personal" } as never;
const split = { id: "e", kind: "expense", source: "shared" } as never;
it.each([
	[
		"a shared expense, read from the server",
		() => <EntryView item={split} titled />,
	],
	["an entry in a pane, beside the list", () => <EntryView item={expense} />],
	["a gone entry in a pane", () => <EntryDetail id="e" placeholder={null} />],
])("%s says nothing", async (_, Shown) => {
	mockReady = true;
	mockRow = "missing";
	expect(await said(<Shown />)).not.toContain(LINE);
});

it("an unread entry in a pane says nothing", async () => {
	mockRow = "error";
	expect(await said(<EntryDetail id="e" placeholder={null} />)).not.toContain(
		LINE,
	);
});
