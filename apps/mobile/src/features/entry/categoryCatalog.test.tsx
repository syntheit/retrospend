import "../../../test/harness";
import type { RetrospendClient } from "@retrospend/api-client";
import type { CategoryRow } from "@retrospend/engine";
import type { AckedEntry, OutboxEntry } from "@/data/outbox";
import {
	createCategoryOnDevice,
	writeCategoryOnDevice,
} from "@/features/settings/categories/deviceCategories";
import {
	categoriesWithDevice,
	type DeviceView,
} from "@/features/settings/categories/deviceView";
import type { Category } from "@/features/settings/categories/source";
import {
	categoryKit,
	GIFTS,
	listedCategory,
	network,
} from "../../../test/categoryKit";
import { flush, renderHook, world } from "../../../test/harness";

import { entryCategoriesOf, entryCategoriesWithDevice } from "./catalog";
import {
	buildExpenseWrite,
	newExpenseDraft,
	pickCategory,
} from "./draftExpense";
import { announceEntryChange } from "./events";
import { useEntryCatalog } from "./hooks";
import { flushEntries, saveEntry } from "./queue";
import { apiTransport, forgetUndoTokens } from "./send";
import { forgetSent } from "./sentRetain";
import type { EntryCatalog } from "./types";

// The composer's categories are the phone's view of them, under both switches
// (the dev flag and the server's categoryWrites): a category made offline is
// listed and an expense can be filed in it, a count switch made offline sets
// the default of a new expense, and both reach the server in order. Either
// switch off: the catalog is the server's, as it was.
const { act } = require("react-test-renderer");
const mockWrites = jest.fn();
jest.mock("@/data/deviceWrites", () => ({
	deviceWrites: () => mockWrites(),
	deviceFlagOn: () => mockWrites() !== null,
}));

const FOOD = "c-food";
const food = listedCategory({ id: FOOD, name: "Food" });

beforeEach(() => {
	mockWrites.mockReset().mockReturnValue(null);
	forgetUndoTokens();
	forgetSent();
});

/** What the engine's overlay answers for a category row. */
const row = (id: string, name: string, over: Partial<CategoryRow> = {}) =>
	({
		id,
		name,
		color: "pink",
		icon: null,
		kind: "EXPENSE",
		excludeByDefault: false,
		version: 99,
		...over,
	}) as CategoryRow;

/** The kit's api with the reads a composer's catalog makes. */
function world_(options: { dev?: boolean; server?: boolean } = {}) {
	const kit = categoryKit(mockWrites, options);
	const list = jest.fn(async (..._a: unknown[]) => ({ items: [food] }));
	const expenses = {
		create: jest.fn(async (..._a: unknown[]) => ({
			undo: "tok-expense",
			expense: { updatedAt: "v1" },
		})),
		list: jest.fn(async (..._a: unknown[]) => ({ items: [] })),
	};
	Object.assign(kit.categories, { list });
	Object.assign(world.api as object, {
		expenses,
		people: { list: jest.fn(async () => ({ people: [] })) },
		currencies: { list: jest.fn(async () => ({ items: [] })) },
		budget: { verdict: jest.fn(async () => null) },
		entry: { catalog: jest.fn(async () => ({ places: [] })) },
		projects: { list: jest.fn(async () => ({ items: [] })) },
	});
	return { ...kit, list, expenses };
}

/** The device as the category sheets hold it. */
const deviceOf = (kit: ReturnType<typeof world_>) => ({
	api: world.api as RetrospendClient,
	outbox: kit.outbox,
	writes: kit.writes as never,
	categoryWrites: true as const,
});

const categoriesOf = (state: ReturnType<typeof useEntryCatalog>) => {
	if (state.status !== "ready") throw new Error(`catalog is ${state.status}`);
	return state.catalog.categories;
};

/** The unsent entries of a category, as the engine names them. */
function nameUnsent(kit: ReturnType<typeof world_>) {
	const unsent = async (id: unknown) =>
		(await kit.outbox.all())
			.filter((e) => e.entity === "categories" && e.targetId === id)
			.map((e) => e.clientId);
	kit.writes.chainOnCategory.mockImplementation(unsent);
	kit.writes.book.mockImplementation(async (op: unknown) => {
		const { categoryId } = (op as { body: { categoryId?: string } }).body;
		return {
			bookedAt: 1,
			changes: [],
			changed: [],
			base: null,
			categoryBase: { version: 4 },
			chainOn: categoryId ? await unsent(categoryId) : [],
		} as never;
	});
}

const expenseIn = (catalog: EntryCatalog, categoryId: string) => {
	const draft = {
		...newExpenseDraft({ id: "e-1", currency: "USD", date: "2026-11-10" }),
		amountText: "20",
		title: "Gift",
	};
	const chosen = pickCategory(
		draft,
		catalog.categories.find((c) => c.id === categoryId),
		categoryId,
	);
	const write = buildExpenseWrite(
		{ ...draft, ...chosen },
		{ locale: "en-US", meId: "me1", catalog },
	);
	if (!write) throw new Error("no write");
	return write;
};

describe("offline: a category made on the phone, and an expense in it", () => {
	it("the composer lists it, and an expense in it queues chained and flushes after it", async () => {
		const kit = world_();
		kit.categories.create.mockRejectedValue(network());
		nameUnsent(kit);
		const device = deviceOf(kit);
		expect(
			await createCategoryOnDevice(device, {
				id: GIFTS,
				name: "Gifts",
				color: "pink",
			}),
		).toMatchObject({ settled: "queued" });
		kit.writes.overlayCategories.mockResolvedValue([
			row(FOOD, "Food"),
			row(GIFTS, "Gifts", { version: 0 }),
		]);
		const { result } = await renderHook(() => useEntryCatalog());
		await flush();
		const catalog = (result.current as { catalog: EntryCatalog }).catalog;
		expect(categoriesOf(result.current).map((c) => c.id)).toEqual([
			FOOD,
			GIFTS,
		]);
		expect(categoriesOf(result.current)[1]).toMatchObject({
			name: "Gifts",
			uses: 0,
			excludeByDefault: false,
		});
		const api = world.api as RetrospendClient;
		await saveEntry({
			outbox: kit.outbox,
			api,
			transport: apiTransport(api),
			waitMs: 0,
			write: expenseIn(catalog, GIFTS),
		});
		const queued = await kit.outbox.all();
		expect(queued.map((e) => e.entity)).toEqual(["categories", "expenses"]);
		expect(queued[1]?.chainOn).toEqual([GIFTS]);
		// The network returns: one flush sends the category, then the expense.
		kit.categories.create.mockResolvedValue({ undo: "tok", version: 0 });
		await flushEntries(kit.outbox, api, apiTransport(api));
		expect(await kit.outbox.all()).toEqual([]);
		expect(kit.categories.create.mock.invocationCallOrder.at(-1)).toBeLessThan(
			kit.expenses.create.mock.invocationCallOrder[0] as number,
		);
		expect(kit.expenses.create).toHaveBeenCalledWith(
			expect.objectContaining({ categoryId: GIFTS }),
			expect.anything(),
		);
	});

	it("after the sync and a pull it is still listed, from the server's rows asked for again", async () => {
		const kit = world_();
		nameUnsent(kit);
		const device = deviceOf(kit);
		kit.categories.create.mockRejectedValue(network());
		await createCategoryOnDevice(device, {
			id: GIFTS,
			name: "Gifts",
			color: "pink",
		});
		kit.writes.overlayCategories.mockResolvedValue([
			row(FOOD, "Food"),
			row(GIFTS, "Gifts", { version: 0 }),
		]);
		const { result } = await renderHook(() => useEntryCatalog());
		await flush();
		expect(categoriesOf(result.current).map((c) => c.id)).toContain(GIFTS);
		// It syncs and a pull compares it: nothing of the phone's holds it any more.
		kit.categories.create.mockResolvedValue({ undo: "tok", version: 0 });
		const api = world.api as RetrospendClient;
		await flushEntries(kit.outbox, api, apiTransport(api));
		await kit.outbox.retire((await kit.outbox.acked()).map((e) => e.clientId));
		kit.list.mockResolvedValue({
			items: [food, listedCategory({ version: 0, expenseCount: 0 })],
		});
		await act(async () => {
			announceEntryChange();
		});
		await flush();
		expect(categoriesOf(result.current).map((c) => c.id)).toEqual([
			FOOD,
			GIFTS,
		]);
		expect(categoriesOf(result.current)[1]).toMatchObject({
			name: "Gifts",
			uses: 0,
		});
	});

	it("either switch off, the catalog is the server's: the category made offline is not listed", async () => {
		for (const options of [{ dev: false }, { server: false }]) {
			const kit = world_(options);
			kit.writes.overlayCategories.mockResolvedValue([
				row(FOOD, "Food"),
				row(GIFTS, "Gifts"),
			]);
			await kit.outbox.enqueue({
				clientId: GIFTS,
				entity: "categories",
				kind: "create",
				targetId: GIFTS,
				baseVersion: null,
				payload: { id: GIFTS, name: "Gifts", color: "pink" },
			});
			const { result, unmount } = await renderHook(() => useEntryCatalog());
			await flush();
			expect(categoriesOf(result.current).map((c) => c.id)).toEqual([FOOD]);
			unmount();
		}
	});
});

describe("offline: a count switch on a category, and a new expense in it", () => {
	it("the expense starts left out, and the server agrees after the sync", async () => {
		const kit = world_();
		kit.categories.update.mockRejectedValue(network());
		nameUnsent(kit);
		const answer = await writeCategoryOnDevice({
			device: deviceOf(kit),
			id: FOOD,
			changes: { excludeByDefault: true },
			opened: { version: 4, name: "Food" },
		});
		expect(answer).toMatchObject({ settled: "queued" });
		kit.writes.overlayCategories.mockResolvedValue([
			row(FOOD, "Food", { excludeByDefault: true, version: 99 }),
		]);
		const { result } = await renderHook(() => useEntryCatalog());
		await flush();
		const catalog = (result.current as { catalog: EntryCatalog }).catalog;
		// The listed category still says it counts: the device's switch shows.
		expect(kit.list).toHaveBeenCalled();
		expect(categoriesOf(result.current)[0]).toMatchObject({
			id: FOOD,
			excludeByDefault: true,
			uses: 2,
		});
		const write = expenseIn(catalog, FOOD);
		expect(write.body).toMatchObject({ excludeFromAnalytics: true });
		const api = world.api as RetrospendClient;
		await saveEntry({
			outbox: kit.outbox,
			api,
			transport: apiTransport(api),
			waitMs: 0,
			write,
		});
		// The category's switch goes first, so the server's default is the one the expense took.
		kit.categories.update.mockResolvedValue({ undo: "tok", version: 5 });
		await flushEntries(kit.outbox, api, apiTransport(api));
		expect(await kit.outbox.all()).toEqual([]);
		const [updateBody] = kit.categories.update.mock.calls.at(-1) as unknown as [
			{ excludeByDefault: boolean; expectedVersion: number },
		];
		expect(updateBody).toEqual({
			id: FOOD,
			excludeByDefault: true,
			expectedVersion: 4,
		});
		const [expenseBody] = kit.expenses.create.mock.calls[0] as unknown as [
			{ excludeFromAnalytics: boolean },
		];
		expect(expenseBody.excludeFromAnalytics).toBe(updateBody.excludeByDefault);
		expect(kit.categories.update.mock.invocationCallOrder.at(-1)).toBeLessThan(
			kit.expenses.create.mock.invocationCallOrder[0] as number,
		);
	});

	it("the store newer than the catalog (a pull landed v4, the catalog is v3): the expense still starts left out", async () => {
		const kit = world_();
		kit.list.mockResolvedValue({
			items: [listedCategory({ id: FOOD, name: "Food", version: 3 })],
		});
		kit.categories.update.mockRejectedValue(network());
		nameUnsent(kit);
		// The device's copy is at v4 (kit default), and the switch rests on it.
		await writeCategoryOnDevice({
			device: deviceOf(kit),
			id: FOOD,
			changes: { excludeByDefault: true },
			opened: { version: 4, name: "Food" },
		});
		kit.writes.overlayCategories.mockResolvedValue([
			row(FOOD, "Food", { excludeByDefault: true }),
		]);
		const { result } = await renderHook(() => useEntryCatalog());
		await flush();
		const catalog = (result.current as { catalog: EntryCatalog }).catalog;
		expect(categoriesOf(result.current)[0]).toMatchObject({
			excludeByDefault: true,
			version: 4,
		});
		expect(expenseIn(catalog, FOOD).body).toMatchObject({
			excludeFromAnalytics: true,
		});
	});

	it("either switch off: the stale default of the listed category", async () => {
		const kit = world_({ server: false });
		kit.writes.overlayCategories.mockResolvedValue([
			row(FOOD, "Food", { excludeByDefault: true }),
		]);
		await kit.outbox.enqueue({
			clientId: "u1",
			entity: "categories",
			kind: "update",
			targetId: FOOD,
			baseVersion: "4",
			payload: { id: FOOD, excludeByDefault: true },
		});
		const { result } = await renderHook(() => useEntryCatalog());
		await flush();
		const catalog = (result.current as { catalog: EntryCatalog }).catalog;
		expect(categoriesOf(result.current)[0]?.excludeByDefault).toBe(false);
		expect(expenseIn(catalog, FOOD).body).toMatchObject({
			excludeFromAnalytics: false,
		});
	});
});

describe("one owner for the categories the phone shows", () => {
	const entry = (
		targetId: string,
		kind: "create" | "update",
		over: Partial<OutboxEntry> = {},
	) =>
		({
			clientId: `e-${targetId}-${kind}`,
			entity: "categories",
			kind,
			targetId,
			state: "pending",
			...over,
		}) as OutboxEntry;
	const view = (over: Partial<DeviceView> = {}): DeviceView => ({
		overlay: [],
		stored: new Map(),
		open: [],
		acked: [],
		...over,
	});

	it("a catalog kept with no versions is never laid under by the device", () => {
		const [category] = entryCategoriesWithDevice(
			[
				{
					id: "a",
					name: "Gifts",
					icon: null,
					tone: 1,
					uses: 2,
					excludeByDefault: false,
				},
			],
			view({
				overlay: [row("a", "Gifts", { excludeByDefault: true })],
				stored: new Map([["a", 4]]),
				open: [entry("a", "update")],
			}),
		);
		expect(category).toMatchObject({ excludeByDefault: false, uses: 2 });
	});

	it("the Categories list and the composer agree on every row, field and version", () => {
		const listed = [
			listedCategory({ id: "a", name: "Gifts", version: 4 }),
			listedCategory({ id: "b", name: "Food", version: 4 }),
			listedCategory({ id: "c", name: "Rent", version: 4 }),
		] as Category[];
		const device = view({
			overlay: [
				row("a", "Presents", { excludeByDefault: true, icon: "Gift" }),
				row("b", "Food", { excludeByDefault: true }),
				row("c", "Rent", { excludeByDefault: true }),
				row("d", "Books", { version: 0 }),
			],
			// "b" was moved on by another device (the store is behind the list).
			stored: new Map([
				["a", 4],
				["b", 3],
				["c", 4],
			]),
			open: [entry("a", "update"), entry("b", "update"), entry("d", "create")],
			acked: [
				{
					...entry("c", "update"),
					ack: { version: "6", pull: 1 },
				} as AckedEntry,
			],
		});
		const settings = categoriesWithDevice(listed, device);
		const composer = entryCategoriesWithDevice(
			entryCategoriesOf(listed),
			device,
		);
		expect(composer.map((c) => c.id)).toEqual(settings.map((c) => c.id));
		for (const [i, category] of composer.entries()) {
			expect(category).toMatchObject({
				name: settings[i]?.name,
				excludeByDefault: settings[i]?.excludeByDefault,
				version: settings[i]?.version,
				uses: settings[i]?.expenseCount,
				icon: settings[i]?.icon,
				tone: settings[i]?.tone,
			});
		}
		// Hand-checked: "a" and "c" show the device's switch, "b" (store behind) and nothing else does, "d" is a held create.
		expect(composer.map((c) => [c.id, c.excludeByDefault, c.version])).toEqual([
			["d", false, 0],
			["b", false, 4],
			["a", true, 4],
			["c", true, 6],
		]);
	});
});
