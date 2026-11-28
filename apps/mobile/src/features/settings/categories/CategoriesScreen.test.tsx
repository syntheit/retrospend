import { forgetUndoTokens } from "@/features/entry/send";
import { forgetSent } from "@/features/entry/sentRetain";
import {
	categoryKit,
	GIFTS,
	listedCategory,
	network,
} from "../../../../test/categoryKit";
import {
	flush,
	lastToast,
	mount,
	pressAsync,
	wait,
	words,
} from "../../../../test/harness";
import { CategoriesScreen } from "./CategoriesScreen";

// The count switch of a category row (its long-press menu) with real presses:
// both switches on, it is booked on the device and queued naming
// `excludeByDefault` alone, based on the version the list showed, and its Undo
// is the outbox's (or the server's revert token once sent); either off, it is
// the two API v1 updates it always was, the second putting the old value back.
const mockWrites = jest.fn();
jest.mock("@/data/deviceWrites", () => ({
	deviceWrites: () => mockWrites(),
	deviceFlagOn: () => mockWrites() !== null,
}));
jest.mock("expo-router", () => ({
	Stack: { Screen: () => null },
	useFocusEffect: (run: () => void) => require("react").useEffect(run, [run]),
}));
jest.mock("@/ui/AddButton", () => ({ AddButton: () => null }));
jest.mock("@/ui/TopBarAction", () => ({ TopBarAction: () => null }));
jest.mock("@/ui/Screen", () => ({
	Screen: ({ children }: { children: unknown }) => children,
}));
jest.mock("../parts", () => ({
	SettingsPage: ({ children }: { children: unknown }) => children,
}));
jest.mock("./CategorySheet", () => ({ CategorySheet: () => null }));
jest.mock("@/ui/RowMenu", () => {
	const { Pressable } = require("react-native");
	return {
		RowMenu: ({
			items,
			children,
		}: {
			items: { id: string; label: string; onPress: () => void }[];
			children: unknown;
		}) => [
			children,
			...items.map((item) => (
				<Pressable
					accessibilityLabel={item.label}
					key={item.id}
					onPress={item.onPress}
				/>
			)),
		],
	};
});
jest.mock("@/ui/List", () => ({
	ListGroup: ({ children }: { children: unknown }) => children,
	ListRow: ({ title, sub }: { title: string; sub: unknown }) => [title, sub],
	CategoryTile: () => null,
	StaleNote: () => null,
}));

beforeEach(() => {
	mockWrites.mockReset().mockReturnValue(null);
	forgetUndoTokens();
	forgetSent();
});

async function open(category = listedCategory()) {
	const kit = (flags: Parameters<typeof categoryKit>[1] = {}) => {
		const made = categoryKit(mockWrites, flags);
		(made.categories as Record<string, unknown>).list = jest.fn(async () => ({
			items: [category],
		}));
		return made;
	};
	return kit;
}

async function show(kit: ReturnType<typeof categoryKit>) {
	const tree = await mount(<CategoriesScreen />);
	await wait(50);
	await flush();
	return { tree, ...kit };
}

describe("the count switch", () => {
	it("both switches on: names excludeByDefault alone, on the list's version, with an Undo that waits for the phone to be online", async () => {
		const kit = (await open())({ deviceVersion: 99 });
		kit.categories.update.mockRejectedValue(network());
		const { tree, writes, outbox } = await show(kit);
		await pressAsync(tree, "Leave out of spending");
		expect(writes.book).toHaveBeenCalledWith({
			kind: "categoryUpdate",
			body: { id: GIFTS, excludeByDefault: true },
		});
		const [entry] = await outbox.all();
		expect(entry).toMatchObject({
			entity: "categories",
			kind: "update",
			baseVersion: "4",
			payload: { id: GIFTS, excludeByDefault: true, title: "Gifts" },
		});
		expect(entry?.payload).not.toHaveProperty("name");
		expect(lastToast().message).toBe(
			"Saved Gifts on this phone. It syncs when you're online.",
		);
		const { undo } = lastToast();
		await undo?.onUndo();
		expect(lastToast().message).toBe("Couldn't undo. Try again from Activity.");
		expect((await outbox.all()).length).toBe(1);
		kit.categories.update.mockResolvedValue({ undo: "tok-late", version: 5 });
		await undo?.onUndo();
		// The server's revert: a token, never a second update that could carry a name.
		expect(kit.categories.undo).toHaveBeenCalledWith(
			expect.objectContaining({ token: "tok-late" }),
			expect.anything(),
		);
		expect(kit.categories.update).toHaveBeenCalledTimes(3);
		for (const [body] of kit.categories.update.mock.calls)
			expect(body).not.toHaveProperty("name");
		expect(lastToast().message).toBe("Undone");
	});

	it("both switches on, online: one update with the flag and the version, no name; Undo is the server's revert token", async () => {
		const kit = (await open())();
		const { tree, categories } = await show(kit);
		await pressAsync(tree, "Leave out of spending");
		expect(categories.update).toHaveBeenCalledTimes(1);
		expect(categories.update).toHaveBeenCalledWith(
			{ id: GIFTS, excludeByDefault: true, expectedVersion: 4 },
			expect.anything(),
		);
		expect(categories.update.mock.calls[0]?.[0]).not.toHaveProperty("name");
		expect(lastToast().message).toBe("Gifts saved");
		await lastToast().undo?.onUndo();
		expect(categories.undo).toHaveBeenCalledWith(
			{ token: "tok-update" },
			expect.anything(),
		);
		// Undo is never a second update, so it cannot carry a name.
		expect(categories.update).toHaveBeenCalledTimes(1);
	});

	it.each([
		["the dev flag off", { dev: false, server: true }],
		["the server's flag off", { dev: true, server: false }],
	])(
		"%s: today's two API v1 updates, the flag alone, no version",
		async (_n, flags) => {
			const kit = (await open(listedCategory({ excludeByDefault: true })))(
				flags,
			);
			const { tree, categories, writes, outbox } = await show(kit);
			await pressAsync(tree, "Count in spending");
			expect(writes.book).not.toHaveBeenCalled();
			expect(categories.update).toHaveBeenCalledWith(
				{ id: GIFTS, excludeByDefault: false },
				expect.anything(),
			);
			await lastToast().undo?.onUndo();
			await flush();
			expect(categories.update).toHaveBeenLastCalledWith(
				{ id: GIFTS, excludeByDefault: true },
				expect.anything(),
			);
			for (const [body] of categories.update.mock.calls)
				expect(body).not.toHaveProperty("name");
			expect(await outbox.all()).toEqual([]);
		},
	);
});

describe("the list under both switches", () => {
	const row = (over: Record<string, unknown> = {}) => ({
		id: GIFTS,
		kind: "EXPENSE",
		name: "Gifts",
		color: "pink",
		icon: null,
		excludeByDefault: false,
		version: 0,
		...over,
	});

	it("shows a create made offline at once, beside the listed ones", async () => {
		const kit = (await open())({});
		kit.writes.overlayCategories.mockResolvedValue([
			row(),
			row({ id: "c-new", name: "Birthdays" }),
		]);
		const { tree } = await show(kit);
		expect(words(tree)).toContain("Birthdays");
		expect(words(tree)).toContain("Gifts");
		expect(words(tree).indexOf("Birthdays")).toBeLessThan(
			words(tree).indexOf("Gifts"),
		);
	});

	it("shows a rename and the count switch the device holds, with the listed count", async () => {
		const kit = (await open())({});
		kit.writes.overlayCategories.mockResolvedValue([
			row({ name: "Presents", excludeByDefault: true }),
		]);
		const { tree } = await show(kit);
		expect(words(tree)).toContain("Presents");
		expect(words(tree)).not.toContain("Gifts");
		expect(words(tree)).toContain("2 expenses");
		expect(words(tree)).toContain("Not counted");
	});

	it("reads the device again after a write, so the switch shows at once offline", async () => {
		const kit = (await open())({});
		let excluded = false;
		kit.writes.overlayCategories.mockImplementation(async () => [
			row({ excludeByDefault: excluded }),
		]);
		kit.categories.update.mockRejectedValue(network());
		kit.writes.book.mockImplementation(async () => {
			excluded = true;
			return {
				bookedAt: 1,
				changes: [],
				changed: [],
				base: null,
				categoryBase: { version: 4 },
			} as never;
		});
		const { tree } = await show(kit);
		expect(words(tree)).not.toContain("Not counted");
		await pressAsync(tree, "Leave out of spending");
		await flush();
		expect(words(tree)).toContain("Not counted");
	});

	it.each([
		["the dev flag off", { dev: false, server: true }],
		["the server's flag off", { dev: true, server: false }],
	])(
		"%s: the list as the server read it, the device not asked",
		async (_n, flags) => {
			const kit = (await open())(flags);
			kit.writes.overlayCategories.mockResolvedValue([
				row({ name: "Presents" }),
			]);
			const { tree } = await show(kit);
			expect(words(tree)).toContain("Gifts");
			expect(words(tree)).not.toContain("Presents");
			expect(kit.writes.overlayCategories).not.toHaveBeenCalled();
		},
	);

	it("an unreadable device leaves the listed rows as they are", async () => {
		const kit = (await open())({});
		kit.writes.overlayCategories.mockResolvedValue(null);
		const { tree } = await show(kit);
		expect(words(tree)).toContain("Gifts");
	});
});
