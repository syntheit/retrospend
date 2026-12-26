import "./harness";
import type { ReactNode } from "react";
import HomeScreen from "../app/(tabs)/home/index";
import { mount, words } from "./harness";

// Home when its figures cannot be read. The rows behind them may be what is
// wrong, so the list that says so has to be there.

jest.mock("expo-router", () => ({ router: { push: () => undefined } }));
jest.mock("@/auth/session", () => ({ useSession: () => ({ api: {} }) }));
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
jest.mock("@/features/entry/SyncIssues", () => ({
	SyncIssues: () => "the list of changes",
}));
jest.mock("@/features/home/Glance", () => ({ Glance: () => null }));
jest.mock("@/features/home/NeedsYou", () => ({ NeedsYou: () => null }));
jest.mock("@/features/notifications/useUnreadCount", () => ({
	useUnreadNotifications: () => 0,
}));
jest.mock("@/features/read/useCachedRead", () => ({
	useCachedRead: () => ({ state: { status: "error" }, reload: async () => {} }),
}));
jest.mock("@/features/read/useReloadOnEntryChange", () => ({
	useReloadOnEntryChange: () => undefined,
}));
jest.mock("@/lib/converter-pref", () => ({ useShowConverter: () => false }));
jest.mock("@/ui/EmptyState", () => ({ EmptyState: () => null }));
jest.mock("@/ui/Screen", () => ({
	Screen: ({ children }: { children: ReactNode }) => children,
}));

it("the changes that need a decision stay reachable when Home cannot be read", async () => {
	const tree = await mount(<HomeScreen />);
	expect(words(tree)).toContain("the list of changes");
});
