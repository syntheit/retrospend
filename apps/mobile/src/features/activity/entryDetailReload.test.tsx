import "../../../test/harness";
import type { ReactNode } from "react";
import { announceEntryChange } from "@/features/entry/events";
import { useUndoToast } from "@/features/write/useUndoToast";
import {
	act,
	flush,
	lastToast,
	mount,
	renderHook,
	words,
	world,
} from "../../../test/harness";
import { EntryDetail } from "./EntryView";
import type { ActivityItem } from "./source";
import { useEntryDetail } from "./useEntryDetail";

// The open entry after a change to it: what the row does not carry (place,
// note, each share) is read again, not only the title and amount above it.

jest.mock("expo-router", () => ({
	Stack: { Screen: () => null },
	router: { canGoBack: () => false },
	useFocusEffect: (run: () => void) => require("react").useEffect(run, [run]),
}));
jest.mock("./EntryActions", () => ({
	useEntryActions: () => ({ menu: [], sheets: null }),
}));
jest.mock("./usePending", () => ({
	usePendingFeed: () => ({ rows: [], loaded: true }),
}));
jest.mock("@/ui/DetailActions", () => ({ DetailActions: () => null }));
jest.mock("@/ui/PaneBar", () => ({ PaneBar: () => null }));
jest.mock("@/ui/List", () => ({
	CategoryTile: () => null,
	StaleNote: () => null,
}));
jest.mock("@/features/read/PartialNote", () => ({
	PartialNote: (): ReactNode => null,
}));
jest.mock("@/features/read/faces", () => ({ useFaces: () => () => [] }));

const usd = (minor: number) => ({ minor, currency: "USD" });

const row = (source: "personal" | "shared", minor: number): ActivityItem =>
	({
		id: "row1",
		source,
		entityId: "e1",
		kind: "expense",
		title: "Dinner",
		amount: usd(minor),
		date: "2026-12-01",
		mine: true,
		locked: false,
		canEdit: true,
	}) as never;

const personal = (location: string, description: string) => ({
	location,
	description,
	amortizeOver: null,
	excludeFromAnalytics: false,
	recurringTemplateId: null,
});

const split = (mine: number, theirs: number) => ({
	notes: null,
	createdBy: { you: true, name: "Sofía Reyes" },
	paidBy: { type: "user", id: "me1" },
	splits: [
		{ type: "user", id: "me1", name: "Sofía Reyes", share: usd(mine) },
		{ type: "guest", id: "g1", name: "Tomás", share: usd(theirs) },
	],
});

/** A server that answers with whatever `now` holds. */
function server(source: "personal" | "shared") {
	const now = {
		row: row(source, 1000),
		personal: personal("Old Cafe", "old note"),
		shared: split(700, 300),
	};
	const api = {
		expenses: {
			row: jest.fn(async () => now.row),
			get: jest.fn(async () => now.personal),
		},
		"shared-expenses": { get: jest.fn(async () => now.shared) },
		recurring: { undoDelete: jest.fn(async () => ({})) },
	};
	world.api = api as never;
	return { api, now };
}

const open = async () => {
	const tree = await mount(<EntryDetail id="row1" placeholder={null} />);
	await flush();
	return tree;
};

/** What every write of an entry ends in (save, undo, bulk, outbox sent). */
const changed = async () => {
	await act(async () => announceEntryChange());
	await flush();
};

it("shows a personal expense's new place and note after it changes", async () => {
	const { api, now } = server("personal");
	const tree = await open();
	expect(words(tree)).toContain("Old Cafe");

	now.personal = personal("New Bar", "new note");
	await changed();

	expect(words(tree)).toContain("New Bar");
	expect(words(tree)).toContain("new note");
	expect(words(tree)).not.toContain("Old Cafe");
	expect(api.expenses.get).toHaveBeenCalledTimes(2);
});

it("shows a split's new shares beside its new total", async () => {
	const { api, now } = server("shared");
	const tree = await open();
	expect(words(tree)).toContain("USD 7.00");

	now.row = row("shared", 3000);
	now.shared = split(1800, 1200);
	await changed();

	expect(words(tree)).toContain("USD 30.00");
	expect(words(tree)).toContain("USD 18.00");
	expect(words(tree)).toContain("USD 12.00");
	expect(words(tree)).not.toContain("USD 7.00");
	expect(api["shared-expenses"].get).toHaveBeenCalledTimes(2);
});

it("keeps what it shows until the new answer is there", async () => {
	const { api } = server("personal");
	const tree = await open();
	api.expenses.get.mockImplementation(() => new Promise(() => {}));
	await changed();
	expect(api.expenses.get).toHaveBeenCalledTimes(2);
	expect(words(tree)).toContain("Old Cafe");
});

it("asks once when an undo both reloads the page and announces", async () => {
	const { api } = server("personal");
	const item = row("personal", 1000);
	const { result } = await renderHook(() => ({
		detail: useEntryDetail(item),
		toast: useUndoToast("recurringDelete"),
	}));
	act(() =>
		result.current.toast({
			message: "Made recurring",
			token: "t",
			onChanged: result.current.detail.reload,
		}),
	);
	await flush();
	api.expenses.get.mockClear();

	await act(async () => {
		await lastToast().undo?.onUndo();
	});
	await flush();

	expect(api.expenses.get).toHaveBeenCalledTimes(1);
});
