/**
 * The device booking of a category write over the pending writes, and what
 * the writes that file into a category do about one that is still unsent.
 * Home ARS in Buenos Aires, blue 1,545; a pulled category "Food" (v2) and
 * "Bills" (v0), both counted by default.
 *
 * - A name is taken over the pulled categories AND the device's own unsent
 *   creates and renames, whose names the entry hands over in memory
 *   (`categoryNames`); a name the entry did not hand over cannot be seen.
 * - An expense, a template or a bulk move into a category the device made or
 *   edited and has not sent books (no unknown_category) and names the entries
 *   it waits for in `chainOn`; once the server has the entry (an ack) it waits
 *   for nothing, and a parked entry is not in the overlay at all.
 * - The create of a category cannot be taken back while a write the device
 *   holds names it, before or after the category was sent.
 * Expected values by hand: USD 20.00 at blue is ARS 30,900.00.
 */
import { CATEGORY_EDIT_FIELDS } from "@retrospend/api-contract/categories";
import { CategoryChangedError } from "@retrospend/domain/category-version";
import { IdTakenError } from "@retrospend/domain/id-taken";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { seededCategoryStore } from "../category-conformance";
import { ARS, uuid } from "../category-vector-types";
import {
	CategoryNameTakenError,
	createCategory,
	updateCategory,
} from "../category-write-local";
import { ConflictError } from "../errors";
import { createExpense, EXPENSE_CREATE } from "../expense-create";
import { fixtureRow } from "../fixtures";
import { LocalDb } from "../local-db";
import { type CategoryRow, InvalidInputError } from "../port";
import {
	type BookedWrite,
	bookIn,
	isDeviceRefusal,
	type WriteBody,
} from "./book";
import { bookBulkIn } from "./bulk";
import {
	type CategoryCreateBody,
	categoryRefusalReason,
	chainOnCategory,
	entryRowsNamingCategory,
	holdsCategory,
	refuseCategoryUncreate,
} from "./category-book";
import { createDeviceEngine, type DeviceEngine } from "./engine";
import { cursor, expense, fakeDeviceApi } from "./fake-api";
import { type PendingEntry, type PendingSource, readOverlaid } from "./pending";
import { categorySeenOf } from "./rebase";

const NOW = Date.parse("2026-11-10T15:00:00.000Z");
const [FOOD, BILLS, GIFTS] = [uuid(1), uuid(2), uuid(3)];
/** Expenses and transfers pulled as far as each other: the device may edit and bulk-move. */
const CAUGHT_UP = { expenses: cursor("200"), transfers: cursor("200") };

const open = () =>
	seededCategoryStore({
		seed: ARS,
		categories: [
			{ id: FOOD, name: "Food", color: "teal", kind: "EXPENSE", version: 2 },
			{ id: BILLS, name: "Bills", color: "blue", kind: "EXPENSE" },
		],
	});

const makeGifts = (over: Partial<CategoryCreateBody> = {}) =>
	({
		kind: "categoryCreate",
		body: { id: GIFTS, name: "Gifts", color: "pink", ...over },
	}) as const;

const lunch = (over: Partial<WriteBody> = {}): WriteBody => ({
	id: uuid(10),
	title: "Gift",
	amount: "20",
	currency: "USD",
	date: "2026-11-10",
	categoryId: GIFTS,
	...over,
});

/** An expense of USD 20.00 in the store, as the pull would have left it, in `categoryId` when given. */
async function expenseIn(
	store: Awaited<ReturnType<typeof open>>,
	id: string,
	category?: { id: string; kind: string; excludeByDefault: boolean },
) {
	await new LocalDb(store).write(
		EXPENSE_CREATE,
		createExpense({
			id,
			title: "t",
			amount: "20",
			currency: "USD",
			date: new Date("2026-11-10T15:00:00.000Z"),
			...(category ? { category } : {}),
		}),
	);
}

/** The entry the phone's list would hold for a booking. */
const entryOf = (
	clientId: string,
	booked: BookedWrite,
	over: Partial<PendingEntry> = {},
): PendingEntry => ({
	clientId,
	entity: "expenses",
	targetId: "x",
	payload: {},
	bookedAt: NOW,
	changes: booked.changes,
	changed: booked.changed,
	parked: false,
	...over,
});

type Op = Parameters<typeof bookIn>[1];
const book = async (
	store: Awaited<ReturnType<typeof open>>,
	op: Op,
	entries: PendingEntry[] = [],
) =>
	readOverlaid(store, entries, 0, (tx) =>
		bookIn(tx, op, CAUGHT_UP, NOW, entries),
	);

describe("a category write is booked without its name", () => {
	it("keeps the row and the fields it named, and the version it was based on", async () => {
		const store = await open();
		const made = await book(store, makeGifts({ excludeByDefault: true }));
		expect(made.changed).toEqual([]);
		expect(made.categoryBase).toBeUndefined();
		expect(made.changes).toEqual([
			{
				table: "categories",
				id: GIFTS,
				before: null,
				after: {
					id: GIFTS,
					kind: "EXPENSE",
					color: "pink",
					icon: null,
					excludeByDefault: true,
					version: 0,
				},
			},
		]);
		expect(JSON.stringify(made)).not.toContain("Gifts");
		const edited = await book(store, {
			kind: "categoryUpdate",
			body: { id: FOOD, color: "red", name: "Meals" },
		});
		expect(edited.changed).toEqual(["name", "color"]);
		expect(edited.categoryBase).toEqual({ version: 2 });
		expect(edited.changes[0]).toMatchObject({
			table: "categories",
			before: { version: 2, color: "teal" },
			after: { version: 3, color: "red" },
		});
		expect(JSON.stringify(edited)).not.toContain("Meals");
	});
});

describe("the name check sees the device's own unsent names", () => {
	it("refuses a name an unsent create holds, in any spacing, and not one differing by case", async () => {
		const store = await open();
		const made = await book(store, makeGifts());
		const entry = entryOf("c1", made, { categoryNames: { [GIFTS]: "Gifts" } });
		const again = (name: string) =>
			book(
				store,
				{
					kind: "categoryCreate",
					body: { id: uuid(4), name, color: "teal" },
				},
				[entry],
			);
		await expect(again("Gifts ")).rejects.toBeInstanceOf(
			CategoryNameTakenError,
		);
		await expect(again(" Gifts")).rejects.toThrow(
			"Category name already exists",
		);
		expect((await again("gifts")).changes).toHaveLength(1);
	});

	it("sees a rename: the new name is taken and the old one is free", async () => {
		const store = await open();
		const renamed = await book(store, {
			kind: "categoryUpdate",
			body: { id: FOOD, name: "Meals" },
		});
		const entry = entryOf("c1", renamed, {
			categoryNames: { [FOOD]: "Meals" },
		});
		const make = (name: string) =>
			book(
				store,
				{ kind: "categoryCreate", body: { id: uuid(4), name, color: "teal" } },
				[entry],
			);
		await expect(make("Meals")).rejects.toBeInstanceOf(CategoryNameTakenError);
		expect((await make("Food")).changes).toHaveLength(1);
	});

	it("cannot see a name the entry did not hand over (the server stays the authority)", async () => {
		const store = await open();
		const made = await book(store, makeGifts());
		const blind = entryOf("c1", made);
		const second = await book(
			store,
			{
				kind: "categoryCreate",
				body: { id: uuid(4), name: "Gifts", color: "teal" },
			},
			[blind],
		);
		expect(second.changes).toHaveLength(1);
	});

	it("is a refusal the device answers with, not a fault: the server decides", () => {
		for (const error of [
			new CategoryNameTakenError(),
			new IdTakenError(),
			new CategoryChangedError(),
			new InvalidInputError("x"),
		])
			expect(isDeviceRefusal(error)).toBe(true);
	});
});

describe("the overlay of a category entry", () => {
	it("lays the name the entry hands over, keeps the store's text otherwise, and leaves the store alone", async () => {
		const store = await open();
		const made = await book(store, makeGifts());
		const renamed = await book(store, {
			kind: "categoryUpdate",
			body: { id: FOOD, color: "red" },
		});
		const entries = [
			entryOf("c1", made, { categoryNames: { [GIFTS]: "Gifts" } }),
			entryOf("c2", renamed),
		];
		const seen = await readOverlaid(store, entries, 0, (tx) => ({
			gifts: tx.get("categories", GIFTS),
			food: tx.get("categories", FOOD),
		}));
		expect(seen.gifts).toMatchObject({ name: "Gifts", color: "pink" });
		expect(seen.food).toMatchObject({ name: "Food", color: "red" });
		expect(store.get("categories", GIFTS)).toBeUndefined();
		expect(store.get("categories", FOOD)?.color).toBe("teal");
	});

	it("takes the version from the ack, as a number, not from the device's count", async () => {
		const store = await open();
		const renamed = await book(store, {
			kind: "categoryUpdate",
			body: { id: FOOD, name: "Meals" },
		});
		// The device counted 3 (2 + 1); the server answered 5.
		const acked = entryOf("c1", renamed, {
			categoryNames: { [FOOD]: "Meals" },
			ack: { version: "5", pull: 1 },
		});
		const row = await readOverlaid(store, [acked], 0, (tx) =>
			tx.get("categories", FOOD),
		);
		expect(row).toMatchObject({ name: "Meals", version: 5 });
	});

	it("leaves an entry out whole when another device only renamed the category (the version moved, no other column)", async () => {
		const store = await open();
		const edited = await book(store, {
			kind: "categoryUpdate",
			body: { id: FOOD, color: "red" },
		});
		await store.transaction((tx) =>
			tx.put("categories", {
				...(tx.get("categories", FOOD) as CategoryRow),
				name: "Meals",
				version: 3,
			}),
		);
		const row = await readOverlaid(store, [entryOf("c1", edited)], 0, (tx) =>
			tx.get("categories", FOOD),
		);
		expect(row).toMatchObject({ name: "Meals", color: "teal", version: 3 });
	});

	it("leaves an entry out whole when a pull moved the category under it", async () => {
		const store = await open();
		const renamed = await book(store, {
			kind: "categoryUpdate",
			body: { id: FOOD, color: "red" },
		});
		await store.transaction((tx) =>
			tx.put("categories", {
				...(tx.get("categories", FOOD) as never as CategoryRow),
				color: "pink",
				version: 3,
			}),
		);
		const row = await readOverlaid(store, [entryOf("c1", renamed)], 0, (tx) =>
			tx.get("categories", FOOD),
		);
		expect(row).toMatchObject({ color: "pink", version: 3 });
	});
});

describe("a write that files into a category the device has not sent", () => {
	it("books an expense into an unsent create, takes its count default, and chains on it", async () => {
		const store = await open();
		const made = await book(store, makeGifts({ excludeByDefault: true }));
		const entry = entryOf("c1", made, { categoryNames: { [GIFTS]: "Gifts" } });
		const booked = await book(store, { kind: "create", body: lunch() }, [
			entry,
		]);
		expect(booked.chainOn).toEqual(["c1"]);
		const row = booked.changes[0];
		expect(row).toMatchObject({
			table: "expenses",
			after: {
				categoryId: GIFTS,
				categoryKind: "EXPENSE",
				excludeFromAnalytics: true,
				homeAmount: "30900.00",
			},
		});
	});

	it("chains on an unsent edit of a pulled category too, and on both when both are unsent", async () => {
		const store = await open();
		const toggle = await book(store, {
			kind: "categoryUpdate",
			body: { id: FOOD, excludeByDefault: true },
		});
		const rename = await book(
			store,
			{ kind: "categoryUpdate", body: { id: FOOD, color: "red" } },
			[entryOf("c1", toggle)],
		);
		const entries = [entryOf("c1", toggle), entryOf("c2", rename)];
		const booked = await book(
			store,
			{ kind: "create", body: lunch({ categoryId: FOOD }) },
			entries,
		);
		expect(booked.chainOn).toEqual(["c1", "c2"]);
		expect(booked.changes[0]).toMatchObject({
			after: { categoryId: FOOD, excludeFromAnalytics: true },
		});
	});

	it("chains a template create and edit, and an expense edit, on the entry", async () => {
		const store = await open();
		const made = await book(store, makeGifts());
		const entries = [entryOf("c1", made)];
		const created = await book(
			store,
			{
				kind: "templateCreate",
				body: {
					id: uuid(20),
					name: "Gift club",
					amount: "20",
					currency: "USD",
					frequency: "MONTHLY",
					nextDueDate: "2026-12-01",
					categoryId: GIFTS,
				},
			},
			entries,
		);
		expect(created.chainOn).toEqual(["c1"]);
		const withTemplate = [...entries, entryOf("t1", created)];
		const edited = await book(
			store,
			{ kind: "templateUpdate", body: { id: uuid(20), categoryId: GIFTS } },
			withTemplate,
		);
		expect(edited.chainOn).toEqual(["c1"]);
		const expenseCreate = await book(
			store,
			{ kind: "create", body: lunch() },
			entries,
		);
		const withExpense = [...entries, entryOf("e1", expenseCreate)];
		const moved = await book(
			store,
			{ kind: "update", body: lunch({ amount: "30" }) },
			withExpense,
		);
		expect(moved.chainOn).toEqual(["c1"]);
	});

	it("waits for nothing once the server has the entry, and for nothing it does not name", async () => {
		const store = await open();
		const made = await book(store, makeGifts());
		const acked = entryOf("c1", made, {
			ack: { version: "0", pull: 1 },
		});
		const booked = await book(store, { kind: "create", body: lunch() }, [
			acked,
		]);
		expect(booked.chainOn).toBeUndefined();
		const other = await book(
			store,
			{ kind: "create", body: lunch({ categoryId: FOOD }) },
			[entryOf("c1", made)],
		);
		expect(other.chainOn).toBeUndefined();
		const none = await book(
			store,
			{ kind: "create", body: lunch({ categoryId: undefined }) },
			[entryOf("c1", made)],
		);
		expect(none.chainOn).toBeUndefined();
	});

	it("does not see a parked entry's category: the booking is refused, as an unknown one", async () => {
		const store = await open();
		const made = await book(store, makeGifts());
		const parked = entryOf("c1", made, { parked: true });
		await expect(
			book(store, { kind: "create", body: lunch() }, [parked]),
		).rejects.toThrow("unknown_category");
		// The chain is still known to whoever needs it (the sender), by the entry.
		expect(chainOnCategory([parked], GIFTS)).toEqual(["c1"]);
	});

	it("names the entries a bulk move into the category waits for", async () => {
		const store = await open();
		await expenseIn(store, "x");
		const made = await book(store, makeGifts({ excludeByDefault: true }));
		const entries = [entryOf("c1", made)];
		const move = (categoryId: string) =>
			readOverlaid(store, entries, 0, (tx) =>
				bookBulkIn(
					tx,
					{ kind: "categorize", categoryId, ids: ["x"] },
					CAUGHT_UP,
					NOW,
					entries,
				),
			);
		const toGifts = await move(GIFTS);
		expect(toGifts.chainOn).toEqual(["c1"]);
		expect(toGifts.reached).toBe(1);
		expect((await move(FOOD)).chainOn).toBeUndefined();
	});
});

describe("the create of a category cannot be taken back while a write names it", () => {
	it("refuses before the category is sent, and after, while an entry names it", async () => {
		const store = await open();
		const made = await book(store, makeGifts());
		const create = entryOf("c1", made);
		const filed = await book(store, { kind: "create", body: lunch() }, [
			create,
		]);
		const dependent = entryOf("e1", filed);
		expect(() => refuseCategoryUncreate([create], GIFTS)).not.toThrow();
		expect(() => refuseCategoryUncreate([create, dependent], GIFTS)).toThrow(
			ConflictError,
		);
		// Sent and accepted, not pulled back yet: the dependent still names it.
		const sent = {
			...create,
			ack: { version: "0", pull: 1 },
		};
		expect(() => refuseCategoryUncreate([sent, dependent], GIFTS)).toThrow(
			ConflictError,
		);
		expect(() => refuseCategoryUncreate([sent], GIFTS)).not.toThrow();
		// Both sent and neither pulled back: the server has the expense, so its
		// uncreate would refuse, and the device refuses first.
		const sentDependent = { ...dependent, ack: { version: "v", pull: 1 } };
		expect(() => refuseCategoryUncreate([sent, sentDependent], GIFTS)).toThrow(
			ConflictError,
		);
		expect(entryRowsNamingCategory([create, dependent], GIFTS)).toEqual([
			{ table: "expenses", id: uuid(10) },
		]);
	});

	it("refuses for an entry the device could not book, reading its payload: no rate, offline", async () => {
		// Offline with no USD rate: Gifts is made, then a USD expense is filed in
		// it. The expense cannot be booked (no rate), so the entry has no rows.
		const store = await seededCategoryStore({ seed: { ...ARS, rates: [] } });
		const made = await book(store, makeGifts());
		const create = {
			...entryOf("c1", made),
			entity: "categories",
			targetId: GIFTS,
			payload: { id: GIFTS },
		};
		const filed = await book(store, { kind: "create", body: lunch() }, [
			create,
		]);
		expect(filed).toMatchObject({ unbooked: "no_rate", changes: [] });
		const dependent = {
			...entryOf("e1", filed),
			entity: "expenses",
			targetId: uuid(10),
			payload: { id: uuid(10), categoryId: GIFTS, currency: "USD" },
			unbooked: "no_rate" as const,
		};
		const sent = { ...create, ack: { version: "0", pull: 1 } };
		// The old guard read only booked rows: it saw nothing here.
		expect(entryRowsNamingCategory([sent, dependent], GIFTS)).toEqual([
			{ table: "expenses", id: uuid(10) },
		]);
		expect(() => refuseCategoryUncreate([sent, dependent], GIFTS)).toThrow(
			ConflictError,
		);
		// Another category, and a delete, name none.
		expect(() =>
			refuseCategoryUncreate(
				[sent, { ...dependent, payload: { id: uuid(10), categoryId: FOOD } }],
				GIFTS,
			),
		).not.toThrow();
		// A template entry reads as a template.
		expect(
			entryRowsNamingCategory(
				[
					{
						...dependent,
						entity: "recurring",
						// A template edit's payload names no id: the entry's target is the row.
						targetId: uuid(20),
						payload: { categoryId: GIFTS },
					},
				],
				GIFTS,
			),
		).toEqual([{ table: "recurringTemplates", id: uuid(20) }]);
	});

	it("chains on a category entry the device could not book, by its payload", () => {
		const refused = {
			clientId: "c1",
			entity: "categories",
			targetId: GIFTS,
			payload: { id: GIFTS, name: "Gifts" },
			bookedAt: NOW,
			changes: [],
			changed: [],
			parked: false,
		};
		expect(chainOnCategory([refused], GIFTS)).toEqual(["c1"]);
		expect(chainOnCategory([refused], FOOD)).toEqual([]);
		expect(
			chainOnCategory([{ ...refused, ack: { version: "0", pull: 1 } }], GIFTS),
		).toEqual([]);
	});

	it("refuses for a template too, and not for an entry in another category", async () => {
		const store = await open();
		const made = await book(store, makeGifts());
		const tmpl = await book(
			store,
			{
				kind: "templateCreate",
				body: {
					id: uuid(20),
					name: "Gift club",
					amount: "20",
					currency: "USD",
					frequency: "MONTHLY",
					nextDueDate: "2026-12-01",
					categoryId: GIFTS,
				},
			},
			[entryOf("c1", made)],
		);
		expect(() =>
			refuseCategoryUncreate([entryOf("c1", made), entryOf("t1", tmpl)], GIFTS),
		).toThrow(ConflictError);
		expect(() =>
			refuseCategoryUncreate([entryOf("t1", tmpl)], FOOD),
		).not.toThrow();
	});
});

describe("on the engine", () => {
	const page = (items: unknown[]) => ({
		items,
		tombstones: [],
		cursor: cursor("100"),
		hasMore: false,
	});
	class Pending implements PendingSource {
		list: PendingEntry[] = [];
		entries = () => this.list;
		retire() {}
		takeLeft = () => [];
	}
	const wire = (id: string, name: string, version: number) => ({
		id,
		name,
		color: "teal",
		icon: null,
		isFixed: false,
		excludeByDefault: false,
		kind: "EXPENSE",
		version,
	});
	async function setup() {
		const pending = new Pending();
		const { api } = fakeDeviceApi({
			rates: {
				asOf: "2026-11-01T09:00:00.000Z",
				rates: [
					{
						id: "r1",
						currency: "ARS",
						type: "blue",
						date: "2026-11-01T00:00:00.000Z",
						unitsPerUsd: "1545",
					},
				],
			},
			expenses: [page([expense("x", "10", "2026-11-05T03:00:00.000Z")])],
			categories: [page([wire(FOOD, "Food", 2)])],
			transfers: [page([])],
		});
		const engine: DeviceEngine = createDeviceEngine(api, "u1", () => NOW, {
			pending,
			warn: vi.fn(),
		});
		await engine.pull();
		return { engine, pending };
	}
	beforeEach(() => vi.useRealTimers());

	it("keeps the pulled version, books a rename over it and is null for a name taken", async () => {
		const { engine, pending } = await setup();
		const edit = await engine.book({
			kind: "categoryUpdate",
			body: { id: FOOD, color: "red" },
		});
		expect(edit?.categoryBase).toEqual({ version: 2 });
		expect(
			await engine.book({
				kind: "categoryCreate",
				body: { id: GIFTS, name: "Food ", color: "teal" },
			}),
		).toBeNull();
		const made = await engine.book({
			kind: "categoryCreate",
			body: { id: GIFTS, name: "Gifts", color: "teal" },
		});
		pending.list = [
			entryOf("c1", made as BookedWrite, {
				categoryNames: { [GIFTS]: "Gifts" },
			}),
		];
		expect(
			await engine.book({
				kind: "categoryCreate",
				body: { id: uuid(4), name: "Gifts", color: "teal" },
			}),
		).toBeNull();
		const filed = await engine.book({ kind: "create", body: lunch() });
		expect(filed?.chainOn).toEqual(["c1"]);
	});

	it("says why it refuses (a name taken over the pulled and the unsent, an id taken) and nothing for a write it books", async () => {
		const { engine, pending } = await setup();
		const reasonOf = async (op: Parameters<DeviceEngine["bookRefusal"]>[0]) =>
			categoryRefusalReason(await engine.bookRefusal(op));
		const create = (id: string, name: string) =>
			({
				kind: "categoryCreate",
				body: { id, name, color: "teal" },
			}) as const;
		expect(await reasonOf(create(GIFTS, "Food"))).toBe("name_taken");
		expect(await reasonOf(create(GIFTS, " Food "))).toBe("name_taken");
		// Case counts: food is a free name beside Food.
		expect(await reasonOf(create(GIFTS, "food"))).toBeNull();
		expect(await reasonOf(create(FOOD, "Other"))).toBe("id_taken");
		const made = await engine.book(create(GIFTS, "Gifts"));
		pending.list = [
			entryOf("c1", made as BookedWrite, {
				categoryNames: { [GIFTS]: "Gifts" },
			}),
		];
		// Offline and unsent: the device's own create holds the name.
		expect(await reasonOf(create(uuid(4), "Gifts"))).toBe("name_taken");
		expect(await reasonOf(create(uuid(4), "Gifts "))).toBe("name_taken");
		expect(await reasonOf(create(uuid(4), "gifts"))).toBeNull();
		// An edit of a category the store holds books; one it does not hold is the server's to decide.
		expect(
			await reasonOf({
				kind: "categoryUpdate",
				body: { id: FOOD, color: "red" },
			}),
		).toBeNull();
		expect(
			await reasonOf({
				kind: "categoryUpdate",
				body: { id: uuid(9), color: "red" },
			}),
		).toBeNull();
	});

	it("lists a category made or renamed and not yet sent by the name it was given", async () => {
		const { engine, pending } = await setup();
		const made = await engine.book(makeGifts());
		const renamed = await engine.book({
			kind: "categoryUpdate",
			body: { id: FOOD, name: "Meals" },
		});
		pending.list = [
			entryOf("c1", made as BookedWrite, {
				categoryNames: { [GIFTS]: "Gifts" },
			}),
			entryOf("c2", renamed as BookedWrite, {
				categoryNames: { [FOOD]: "Meals" },
			}),
		];
		const rows = await engine.readWithPending((view) =>
			view.list("categories").map((c) => [c.id, c.name]),
		);
		expect(rows?.sort()).toEqual(
			[
				[FOOD, "Meals"],
				[GIFTS, "Gifts"],
			].sort(),
		);
	});
});

describe("a category made on the device is taken back through the store", () => {
	async function made() {
		const store = await open();
		const db = new LocalDb(store);
		const { undo } = await db.write(
			"category.create",
			createCategory({ id: GIFTS, name: "Gifts", color: "pink" }),
		);
		return { store, db, undo };
	}

	it("takes it back and brings it back clean while nothing names it", async () => {
		const { store, db, undo } = await made();
		const redo = await db.undo(undo);
		expect(store.get("categories", GIFTS)).toBeUndefined();
		await db.undo(redo);
		expect(store.get("categories", GIFTS)?.name).toBe("Gifts");
	});

	it("refuses while an expense in the store names it", async () => {
		const { store, db, undo } = await made();
		await expenseIn(store, "held", {
			id: GIFTS,
			kind: "EXPENSE",
			excludeByDefault: false,
		});
		await expect(db.undo(undo)).rejects.toBeInstanceOf(ConflictError);
		expect(store.get("categories", GIFTS)?.name).toBe("Gifts");
	});

	it.each([
		["a template", "recurringTemplates"],
		["a share", "shares"],
		["an envelope link", "envelopeCategories"],
	] as const)("refuses while %s names it", async (_name, table) => {
		const { store, db, undo } = await made();
		await store.transaction((tx) =>
			tx.put(table, {
				...fixtureRow(table, "held"),
				categoryId: GIFTS,
			} as never),
		);
		await expect(db.undo(undo)).rejects.toBeInstanceOf(ConflictError);
		expect(store.get("categories", GIFTS)?.name).toBe("Gifts");
	});

	it("puts an edit's replaced fields back, and refuses once another edit moved the row", async () => {
		const store = await open();
		const db = new LocalDb(store);
		const { undo } = await db.write(
			"category.update",
			updateCategory({ id: FOOD, color: "red", excludeByDefault: true }),
		);
		expect(store.get("categories", FOOD)).toMatchObject({
			color: "red",
			excludeByDefault: true,
			version: 3,
		});
		await db.undo(undo);
		expect(store.get("categories", FOOD)).toMatchObject({
			color: "teal",
			excludeByDefault: false,
			version: 2,
		});
		await db.write(
			"category.update",
			updateCategory({ id: FOOD, color: "red" }),
		);
		await db.write(
			"category.update",
			updateCategory({ id: FOOD, icon: "cart" }),
		);
		await expect(db.undo(undo)).rejects.toBeInstanceOf(ConflictError);
		expect(store.get("categories", FOOD)?.icon).toBe("cart");
	});
});

describe("the fields an edit names", () => {
	it("are the contract's editable fields, each one named when it is set and none when it is left out", async () => {
		const everything = {
			name: "Meals",
			color: "red",
			icon: "cart",
			excludeByDefault: true,
		};
		expect(Object.keys(everything).sort()).toEqual(
			[...CATEGORY_EDIT_FIELDS].sort(),
		);
		const store = await open();
		const named = await book(store, {
			kind: "categoryUpdate",
			body: { id: FOOD, ...everything },
		});
		expect([...named.changed].sort()).toEqual([...CATEGORY_EDIT_FIELDS].sort());
		const one = await book(store, {
			kind: "categoryUpdate",
			body: { id: FOOD, icon: "cart" },
		});
		expect(one.changed).toEqual(["icon"]);
	});
});

describe("holdsCategory and the stored version", () => {
	it("is refuseCategoryUncreate as a yes or no: an entry that files an expense into it holds it", () => {
		const held: PendingEntry = {
			clientId: "e1",
			entity: "expenses",
			targetId: uuid(10),
			payload: { categoryId: GIFTS },
			bookedAt: NOW,
			changes: [],
			changed: [],
			parked: false,
			unbooked: "no_rate",
		};
		expect(holdsCategory([held], GIFTS)).toBe(true);
		expect(holdsCategory([held], FOOD)).toBe(false);
		expect(holdsCategory([], GIFTS)).toBe(false);
	});

	it("reads the version of a pulled category, and nothing for a row with none or a missing row", async () => {
		const store = await open();
		await store.transaction((tx) =>
			tx.put("categories", {
				id: uuid(9),
				kind: "EXPENSE",
				name: "Old",
				color: "teal",
				icon: null,
				excludeByDefault: false,
			} as unknown as CategoryRow),
		);
		await readOverlaid(store, [], 0, (tx) => {
			expect(categorySeenOf(tx, FOOD)).toEqual({ version: 2 });
			expect(categorySeenOf(tx, BILLS)).toEqual({ version: 0 });
			expect(categorySeenOf(tx, uuid(9))).toBeNull();
			expect(categorySeenOf(tx, GIFTS)).toBeNull();
		});
	});
});
