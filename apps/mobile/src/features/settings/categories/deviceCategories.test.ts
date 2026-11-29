import { CATEGORY_EDIT_FIELDS } from "@retrospend/api-contract/categories";
import type { BookedWrite } from "@retrospend/engine/device";
import { chainOnCategory, holdsCategory } from "@retrospend/engine/device";
import type { DeviceWrites } from "@/data/device-engine";
import { createOutbox, type OutboxEntry } from "@/data/outbox";
import { PARKED_CATEGORY } from "@/data/outbox-chain";
import { createPendingSource } from "@/data/pendingSource";
import { createMemoryStore } from "@/data/store";
import { flushEntries } from "@/features/entry/queue";
import { apiTransport, forgetUndoTokens } from "@/features/entry/send";
import { takesWrites } from "../../../../test/serverFlags";
import {
	type CategoryChanges,
	type CategoryDevice,
	createCategoryOnDevice,
	undoCategoryOnDevice,
	writeCategoryOnDevice,
} from "./deviceCategories";
import {
	categoryOffer,
	planCategoryRebase,
	renameParkedCategory,
} from "./rebaseCategory";

// A person's category create and edit under the dev flag: booked on the
// device, queued with the version it was based on, sent once, and kept on the
// phone while the server cannot be reached. Without the server's flag nothing
// is booked or queued: the caller writes online.

const mockWrites = jest.fn();
jest.mock("@/data/deviceWrites", () => ({ deviceWrites: () => mockWrites() }));
let mockNextId = 0;
jest.mock("@/data/ids", () => ({
	newClientId: () =>
		`00000000-0000-4000-8000-${String(++mockNextId).padStart(12, "0")}`,
}));

const GIFTS = "6f1d1c1e-5b0e-4f5c-9c33-0a4a1c0f8a11";
const LUNCH = "8b3f3e30-7d20-4b7e-9e55-2c6c3e2bac33";
const network = () => new Error("Network request failed");
const problem = (status: number, code: string) =>
	Object.assign(new Error(code), { status, code });

const categoryRow = (id: string, over: Record<string, unknown> = {}) => ({
	id,
	kind: "EXPENSE",
	color: "pink",
	icon: null,
	excludeByDefault: false,
	version: 0,
	...over,
});

const booked = (over: Partial<BookedWrite> = {}): BookedWrite => ({
	bookedAt: 1,
	changes: [
		{
			table: "categories",
			id: GIFTS,
			before: null,
			after: categoryRow(GIFTS) as never,
		},
	],
	changed: [],
	base: null,
	...over,
});

function deviceWith(
	api: Record<string, unknown>,
	book: DeviceWrites["book"],
	categoryWrites = true,
) {
	const outbox = createOutbox(createMemoryStore(), "scope");
	const pending = createPendingSource(outbox);
	const refresh = jest.fn(async () => pending.refresh());
	// The engine's own checks over the phone's own lists, as `writesFor` builds them.
	const writes = {
		book,
		refresh,
		pullsBegun: () => 1,
		storedCategory: jest.fn(async () => ({ version: 7 })),
		categoryRefusal: jest.fn(async () => null),
		chainOnCategory: async (id: string) => {
			await pending.refresh();
			return chainOnCategory(pending.entries(), id);
		},
		categoryHeld: async (id: string) => {
			await pending.refresh();
			return holdsCategory(pending.entries(), id);
		},
	} as unknown as DeviceWrites & { refresh: jest.Mock };
	mockWrites.mockReturnValue(writes);
	const device: CategoryDevice = {
		api: takesWrites(api),
		outbox,
		writes,
		categoryWrites,
	};
	return { device, outbox, writes };
}

const seen = (version: number, name = "Gifts") => ({ version, name });
const createBody = { id: GIFTS, name: "Gifts", color: "pink" } as const;
const flush = (d: CategoryDevice) =>
	flushEntries(d.outbox, d.api, apiTransport(d.api));

beforeEach(() => {
	forgetUndoTokens();
	mockWrites.mockReset();
	mockNextId = 0;
});

describe("without the server's flag", () => {
	it("books nothing and queues nothing: every category write is online", async () => {
		const book = jest.fn(async () => booked());
		const { device, outbox } = deviceWith({}, book, false);
		expect(await createCategoryOnDevice(device, createBody)).toEqual({
			settled: "online",
		});
		expect(
			await writeCategoryOnDevice({
				device,
				id: GIFTS,
				changes: { color: "red" },
				opened: seen(3),
			}),
		).toEqual({ settled: "online" });
		expect(book).not.toHaveBeenCalled();
		expect(await outbox.all()).toEqual([]);
	});
});

describe("a category create under the flag", () => {
	it("books, queues under its own id with the name in the payload only, sends it, and keeps the answered version", async () => {
		const create = jest.fn(async () => ({ undo: "tok", version: 0 }));
		const { device, outbox, writes } = deviceWith(
			{ categories: { create } },
			async () => booked(),
		);
		const out = await createCategoryOnDevice(device, createBody);
		expect(out).toMatchObject({
			settled: "synced",
			clientId: GIFTS,
			undo: { entity: "categories", token: "tok", kind: "create" },
		});
		expect(create).toHaveBeenCalledWith(
			{ id: GIFTS, name: "Gifts", color: "pink" },
			expect.objectContaining({ context: { idempotencyKey: GIFTS } }),
		);
		expect(await outbox.all()).toEqual([]);
		const [acked] = await outbox.acked();
		expect(acked).toMatchObject({
			entity: "categories",
			kind: "create",
			targetId: GIFTS,
			payload: createBody,
		});
		expect(acked?.ack.version).toBe("0");
		expect(JSON.stringify(acked?.device)).not.toContain("Gifts");
		expect(writes.refresh).toHaveBeenCalled();
	});

	it("is online when the device could not book it and gives no reason (the server decides)", async () => {
		const { device, outbox } = deviceWith({}, async () => null);
		expect(await createCategoryOnDevice(device, createBody)).toEqual({
			settled: "online",
		});
		expect(await outbox.all()).toEqual([]);
	});

	it("is refused, not online, when the device refuses it: a name taken, an id taken", async () => {
		const create = jest.fn(async () => ({ undo: "tok", version: 0 }));
		const { device, outbox, writes } = deviceWith(
			{ categories: { create } },
			async () => null,
		);
		for (const reason of ["name_taken", "id_taken"] as const) {
			(writes.categoryRefusal as jest.Mock).mockResolvedValueOnce(reason);
			expect(await createCategoryOnDevice(device, createBody)).toEqual({
				settled: "refused",
				reason,
			});
		}
		expect(writes.categoryRefusal).toHaveBeenCalledWith({
			kind: "categoryCreate",
			body: createBody,
		});
		expect(create).not.toHaveBeenCalled();
		expect(await outbox.all()).toEqual([]);
	});

	it("waits in the outbox offline, and the next flush sends it", async () => {
		let online = false;
		const create = jest.fn(async () => {
			if (!online) throw network();
			return { undo: "tok", version: 0 };
		});
		const { device, outbox } = deviceWith(
			{ categories: { create } },
			async () => booked(),
		);
		expect(await createCategoryOnDevice(device, createBody)).toMatchObject({
			settled: "queued",
		});
		online = true;
		await outbox.requeue(GIFTS);
		await flush(device);
		expect(await outbox.all()).toEqual([]);
		expect(create).toHaveBeenCalledTimes(2);
	});

	it("a name the server holds parks as a conflict, and a taken id parks as id_taken, never as sent", async () => {
		for (const code of ["conflict", "id_taken"]) {
			const create = jest.fn(async () => {
				throw problem(409, code);
			});
			const { device, outbox } = deviceWith(
				{ categories: { create } },
				async () => booked(),
			);
			expect(await createCategoryOnDevice(device, createBody)).toMatchObject({
				settled: "parked",
			});
			expect((await outbox.all())[0]).toMatchObject({
				state: "conflict",
				lastError: code,
			});
		}
	});
});

describe("a category edit under the flag", () => {
	const editBooked = (version = 7) =>
		booked({
			categoryBase: { version },
			changes: [
				{
					table: "categories",
					id: GIFTS,
					before: categoryRow(GIFTS, { version }) as never,
					after: categoryRow(GIFTS, {
						version: version + 1,
						excludeByDefault: true,
					}) as never,
				},
			],
			changed: ["excludeByDefault"],
		});

	it("is checked against the version the sheet showed, not the device's copy at Save, and adopts the answered version", async () => {
		const update = jest.fn(async (_body: Record<string, unknown>) => ({
			undo: "tok",
			version: 9,
		}));
		const { device, outbox } = deviceWith(
			{ categories: { update } },
			async () => editBooked(7),
		);
		const out = await writeCategoryOnDevice({
			device,
			id: GIFTS,
			changes: { excludeByDefault: true },
			opened: seen(5),
		});
		expect(out).toMatchObject({ settled: "synced" });
		expect(update).toHaveBeenCalledWith(
			{ id: GIFTS, excludeByDefault: true, expectedVersion: 5 },
			expect.anything(),
		);
		// The device's own count (8) is never kept: the answer's 9 is.
		expect((await outbox.acked())[0]?.ack.version).toBe("9");
	});

	it("keeps the name the row is called by in the payload and never sends it", async () => {
		const update = jest.fn(async (_body: Record<string, unknown>) => ({
			undo: "tok",
			version: 9,
		}));
		const { device, outbox } = deviceWith(
			{ categories: { update } },
			async () => editBooked(),
		);
		await writeCategoryOnDevice({
			device,
			id: GIFTS,
			changes: { excludeByDefault: true },
			opened: seen(5),
			title: "Gifts",
		});
		expect(update.mock.calls[0]?.[0]).toEqual({
			id: GIFTS,
			excludeByDefault: true,
			expectedVersion: 5,
		});
		expect((await outbox.acked())[0]?.payload).toMatchObject({
			title: "Gifts",
		});
	});

	it("takes the device's own version when the screen read none, and is unreadable with neither", async () => {
		const update = jest.fn(async (_body: Record<string, unknown>) => ({
			undo: "tok",
			version: 9,
		}));
		const withBase = deviceWith({ categories: { update } }, async () =>
			editBooked(7),
		);
		await writeCategoryOnDevice({
			device: withBase.device,
			id: GIFTS,
			changes: { color: "red" },
			opened: null,
		});
		expect(update).toHaveBeenCalledWith(
			expect.objectContaining({ expectedVersion: 7 }),
			expect.anything(),
		);
		const none = deviceWith({}, async () => booked());
		expect(
			await writeCategoryOnDevice({
				device: none.device,
				id: GIFTS,
				changes: { color: "red" },
				opened: null,
			}),
		).toEqual({ settled: "unreadable" });
		expect(await none.outbox.all()).toEqual([]);
	});

	it("sends a name only for a rename: the same name as the sheet showed is dropped", async () => {
		const update = jest.fn(async (_body: Record<string, unknown>) => ({
			undo: "tok",
			version: 9,
		}));
		const { device, outbox } = deviceWith(
			{ categories: { update } },
			async () => editBooked(),
		);
		// Same text as shown, with a color: only the color goes.
		await writeCategoryOnDevice({
			device,
			id: GIFTS,
			changes: { name: "Gifts", color: "red" },
			opened: seen(5, "Gifts"),
		});
		expect(update.mock.calls[0]?.[0]).toEqual({
			id: GIFTS,
			color: "red",
			expectedVersion: 5,
		});
		// A different text is a rename and goes.
		await writeCategoryOnDevice({
			device,
			id: GIFTS,
			changes: { name: "Presents" },
			opened: seen(9, "Gifts"),
		});
		expect(update.mock.calls[1]?.[0]).toEqual({
			id: GIFTS,
			name: "Presents",
			expectedVersion: 9,
		});
		// Trailing spaces are another text: the domain's rule is trim-exact.
		await writeCategoryOnDevice({
			device,
			id: GIFTS,
			changes: { name: "Gifts " },
			opened: seen(10, "Gifts"),
		});
		expect(update.mock.calls[2]?.[0]).toMatchObject({ name: "Gifts " });
		expect(await outbox.all()).toEqual([]);
	});

	it("a save that names nothing new books nothing and queues nothing", async () => {
		const book = jest.fn(async () => editBooked());
		const { device, outbox } = deviceWith({}, book);
		expect(
			await writeCategoryOnDevice({
				device,
				id: GIFTS,
				changes: { name: "Gifts" },
				opened: seen(5, "Gifts"),
			}),
		).toEqual({ settled: "unchanged" });
		expect(book).not.toHaveBeenCalled();
		expect(await outbox.all()).toEqual([]);
	});

	it("is refused as sync first when the device holds the category with no version", async () => {
		const update = jest.fn();
		const { device, outbox, writes } = deviceWith(
			{ categories: { update } },
			async () => null,
		);
		(writes.categoryRefusal as jest.Mock).mockResolvedValueOnce("sync_first");
		expect(
			await writeCategoryOnDevice({
				device,
				id: GIFTS,
				changes: { color: "red" },
				opened: seen(5),
			}),
		).toEqual({ settled: "refused", reason: "sync_first" });
		expect(update).not.toHaveBeenCalled();
		expect(await outbox.all()).toEqual([]);
	});

	it("is online when the device cannot book an edit and gives no reason", async () => {
		const { device, outbox } = deviceWith({}, async () => null);
		expect(
			await writeCategoryOnDevice({
				device,
				id: GIFTS,
				changes: { color: "red" },
				opened: seen(5),
			}),
		).toEqual({ settled: "online" });
		expect(await outbox.all()).toEqual([]);
	});

	it("queues behind an unsent create of the same category and is sent after it with the created version", async () => {
		const create = jest.fn(async () => ({ undo: "t1", version: 0 }));
		const update = jest.fn(async () => ({ undo: "t2", version: 1 }));
		const { device, outbox } = deviceWith(
			{ categories: { create, update } },
			async () => editBooked(0),
		);
		await outbox.enqueue({
			clientId: GIFTS,
			entity: "categories",
			kind: "create",
			targetId: GIFTS,
			baseVersion: null,
			payload: createBody,
		});
		const out = await writeCategoryOnDevice({
			device,
			id: GIFTS,
			changes: { excludeByDefault: true },
			opened: null,
		});
		expect(out).toMatchObject({ settled: "synced" });
		expect(create).toHaveBeenCalledTimes(1);
		// The edit rests on what the create's answer named.
		expect(update).toHaveBeenCalledWith(
			{ id: GIFTS, excludeByDefault: true, expectedVersion: 0 },
			expect.anything(),
		);
	});

	it("a write whose send was attempted and failed (offline) is not in flight: the next edit chains behind it and both go when the network returns", async () => {
		let online = false;
		const create = jest.fn(async () => {
			if (!online) throw network();
			return { undo: "t1", version: 0 };
		});
		const update = jest.fn(async (..._body: unknown[]) => ({
			undo: "t2",
			version: 1,
		}));
		const { device, outbox } = deviceWith(
			{ categories: { create, update } },
			async () => editBooked(0),
		);
		expect(await createCategoryOnDevice(device, createBody)).toMatchObject({
			settled: "queued",
		});
		const edit = (changes: CategoryChanges) =>
			writeCategoryOnDevice({
				device,
				id: GIFTS,
				changes,
				opened: seen(0),
			});
		const second = await edit({ color: "red" });
		expect(second).toMatchObject({ settled: "queued" });
		const third = await edit({ excludeByDefault: true });
		expect(third).toMatchObject({ settled: "queued" });
		const waiting = await outbox.all();
		expect(waiting.map((e) => e.baseVersion)).toEqual([
			null,
			{ after: GIFTS },
			{ after: (waiting[1] as OutboxEntry).clientId },
		]);
		online = true;
		await flush(device);
		expect(await outbox.all()).toEqual([]);
		expect(update.mock.calls.map(([body]) => body)).toEqual([
			{ id: GIFTS, color: "red", expectedVersion: 0 },
			{ id: GIFTS, excludeByDefault: true, expectedVersion: 1 },
		]);
	});

	it("a row left `sending` by a crash does not block it offline: the edit chains behind it; a parked write blocks", async () => {
		const create = jest.fn(async () => {
			throw network();
		});
		const { device, outbox } = deviceWith(
			{ categories: { create } },
			async () => editBooked(),
		);
		await createCategoryOnDevice(device, createBody);
		const edit = (d: CategoryDevice) =>
			writeCategoryOnDevice({
				device: d,
				id: GIFTS,
				changes: { color: "red" },
				opened: seen(0),
			});
		await outbox.markSending(GIFTS);
		expect(await edit(device)).toMatchObject({ settled: "queued" });
		expect((await outbox.all())[1]?.baseVersion).toEqual({ after: GIFTS });
		await outbox.markConflict(GIFTS, "conflict");
		expect(await edit(device)).toEqual({ settled: "blocked" });
	});

	it("a moved category parks as category_changed and Try again re-bases it on the pulled row", async () => {
		const update = jest.fn(async (body: { expectedVersion: number }) => {
			if (body.expectedVersion !== 6) throw problem(409, "category_changed");
			return { undo: "tok", version: 7 };
		});
		const previewUpdate = jest.fn(async () => ({
			changes: [],
			unchanged: [],
			unavailable: [],
		}));
		const { device, outbox, writes } = deviceWith(
			{ categories: { update, previewUpdate } },
			async () => editBooked(),
		);
		expect(
			await writeCategoryOnDevice({
				device,
				id: GIFTS,
				changes: { excludeByDefault: true },
				opened: seen(3),
			}),
		).toMatchObject({ settled: "parked" });
		const parked = (await outbox.all())[0];
		expect(parked).toMatchObject({
			state: "conflict",
			lastError: "category_changed",
			baseVersion: "3",
		});
		// Another device's change reaches the phone: the category is at version 6.
		(writes.storedCategory as jest.Mock).mockResolvedValue({ version: 6 });
		const clientId = parked?.clientId as string;
		const plan = await planCategoryRebase({ outbox, writes, clientId });
		expect(plan).toMatchObject({
			version: 6,
			payload: { id: GIFTS, excludeByDefault: true },
		});
		const offer = await categoryOffer({
			outbox,
			api: device.api,
			writes,
			clientId,
			options: { signal: new AbortController().signal },
			done: async (next) => {
				await flush(device);
				return !(await outbox.all()).some((e) => e.clientId === next);
			},
		});
		// The dry run is over the pulled version, and names only the fields the person changed.
		expect(previewUpdate).toHaveBeenCalledWith(
			{ id: GIFTS, excludeByDefault: true, expectedVersion: 6 },
			expect.anything(),
		);
		expect(await offer?.save()).toBe(true);
		expect(update).toHaveBeenLastCalledWith(
			{ id: GIFTS, excludeByDefault: true, expectedVersion: 6 },
			expect.anything(),
		);
		expect((await outbox.acked()).at(-1)?.ack.version).toBe("7");
	});

	it("Try again saves again every field the contract lets an edit name", async () => {
		const update = jest.fn(async () => {
			throw problem(409, "category_changed");
		});
		const { device, outbox, writes } = deviceWith(
			{ categories: { update } },
			async () => editBooked(),
		);
		const everything = {
			name: "Presents",
			color: "red",
			icon: "cart",
			excludeByDefault: true,
		};
		expect(Object.keys(everything).sort()).toEqual(
			[...CATEGORY_EDIT_FIELDS].sort(),
		);
		await writeCategoryOnDevice({
			device,
			id: GIFTS,
			changes: everything,
			opened: seen(3, "Gifts"),
		});
		const clientId = (await outbox.all())[0]?.clientId as string;
		(writes.storedCategory as jest.Mock).mockResolvedValue({ version: 6 });
		const plan = await planCategoryRebase({ outbox, writes, clientId });
		expect(plan?.payload).toEqual({ id: GIFTS, ...everything });
	});

	it("Try again has nothing to re-base when the category is not in the pulled store", async () => {
		const update = jest.fn(async () => {
			throw problem(409, "category_changed");
		});
		const { device, outbox, writes } = deviceWith(
			{ categories: { update } },
			async () => editBooked(),
		);
		await writeCategoryOnDevice({
			device,
			id: GIFTS,
			changes: { color: "red" },
			opened: seen(3),
		});
		(writes.storedCategory as jest.Mock).mockResolvedValue(null);
		const clientId = (await outbox.all())[0]?.clientId as string;
		expect(await planCategoryRebase({ outbox, writes, clientId })).toBeNull();
		// Nothing was swapped: the parked entry is still the one entry.
		expect((await outbox.all()).map((e) => e.clientId)).toEqual([clientId]);
	});
});

describe("a name taken has its own way out", () => {
	it("renames a parked create under a new key for the same category, and what waited for it waits for the new entry", async () => {
		const create = jest.fn(async (body: { name: string }) => {
			if (body.name === "Gifts") throw problem(409, "conflict");
			return { undo: "tok", version: 0 };
		});
		const { device, outbox, writes } = deviceWith(
			{ categories: { create } },
			async () => booked(),
		);
		await createCategoryOnDevice(device, createBody);
		await outbox.enqueue({
			clientId: LUNCH,
			entity: "expenses",
			kind: "create",
			targetId: LUNCH,
			baseVersion: null,
			payload: { id: LUNCH, categoryId: GIFTS },
			chainOn: [GIFTS],
		});
		await outbox.markConflict(GIFTS, "conflict");
		const out = await renameParkedCategory({
			outbox,
			writes,
			clientId: GIFTS,
			name: "Presents",
		});
		expect(out).toMatchObject({ status: "renamed" });
		const [category, expense] = await outbox.all();
		expect(category).toMatchObject({
			targetId: GIFTS,
			kind: "create",
			state: "pending",
			payload: { id: GIFTS, name: "Presents", color: "pink" },
		});
		expect(category?.clientId).not.toBe(GIFTS);
		expect(expense).toMatchObject({
			state: "pending",
			chainOn: [category?.clientId],
		});
		await flush(device);
		// It is written under the category's own id, and the expense goes after it.
		expect(create).toHaveBeenLastCalledWith(
			{ id: GIFTS, name: "Presents", color: "pink" },
			expect.objectContaining({
				context: { idempotencyKey: category?.clientId },
			}),
		);
		expect((await outbox.all()).filter((e) => e.state === "conflict")).toEqual(
			[],
		);
	});

	it("refuses a rename the device refuses too, and an entry that is not a name taken", async () => {
		const create = jest.fn(async () => {
			throw problem(409, "conflict");
		});
		const { device, outbox, writes } = deviceWith(
			{ categories: { create } },
			async () => booked(),
		);
		await createCategoryOnDevice(device, createBody);
		(writes as { book: unknown }).book = jest.fn(async () => null);
		expect(
			await renameParkedCategory({
				outbox,
				writes,
				clientId: GIFTS,
				name: "Food",
			}),
		).toEqual({ status: "refused" });
		await outbox.requeue(GIFTS);
		expect(
			await renameParkedCategory({
				outbox,
				writes,
				clientId: GIFTS,
				name: "Presents",
			}),
		).toEqual({ status: "not_parked" });
	});
});

describe("taking a category write back", () => {
	const unsentCreate = (outbox: CategoryDevice["outbox"]) =>
		outbox.enqueue({
			clientId: GIFTS,
			entity: "categories",
			kind: "create",
			targetId: GIFTS,
			baseVersion: null,
			payload: createBody,
		});
	const expenseNaming = (
		outbox: CategoryDevice["outbox"],
		over: Record<string, unknown> = {},
	) =>
		outbox.enqueue({
			clientId: LUNCH,
			entity: "expenses",
			kind: "create",
			targetId: LUNCH,
			baseVersion: null,
			payload: { id: LUNCH, categoryId: GIFTS },
			...over,
		} as never);

	it("a create that never left is taken out of the outbox, with no request", async () => {
		const undo = jest.fn();
		const { device, outbox } = deviceWith({ categories: { undo } }, async () =>
			booked(),
		);
		await unsentCreate(outbox);
		expect(await undoCategoryOnDevice({ device, clientId: GIFTS })).toBe(
			"undone",
		);
		expect(await outbox.all()).toEqual([]);
		expect(undo).not.toHaveBeenCalled();
	});

	it("is refused while a queued write waits for the category (its chain), and nothing is removed", async () => {
		const undo = jest.fn();
		const { device, outbox } = deviceWith({ categories: { undo } }, async () =>
			booked(),
		);
		await unsentCreate(outbox);
		await expenseNaming(outbox, { chainOn: [GIFTS] });
		expect(await undoCategoryOnDevice({ device, clientId: GIFTS })).toBe(
			"failed",
		);
		expect((await outbox.all()).map((e) => e.clientId)).toEqual([GIFTS, LUNCH]);
		expect(undo).not.toHaveBeenCalled();
	});

	it("is refused for an expense the device could not book (no rate), which names the category in its payload only", async () => {
		const { device, outbox } = deviceWith({}, async () => booked());
		await unsentCreate(outbox);
		await expenseNaming(outbox, {
			device: { bookedAt: 1, changes: [], changed: [], unbooked: "no_rate" },
		});
		expect(await undoCategoryOnDevice({ device, clientId: GIFTS })).toBe(
			"failed",
		);
		expect((await outbox.all()).map((e) => e.clientId)).toEqual([GIFTS, LUNCH]);
	});

	it("after the send, takes it back through the answer's token", async () => {
		const create = jest.fn(async () => ({ undo: "tok-create", version: 0 }));
		const undo = jest.fn(async () => ({ id: GIFTS, redo: "r" }));
		const { device, outbox } = deviceWith(
			{ categories: { create, undo } },
			async () => booked(),
		);
		await createCategoryOnDevice(device, createBody);
		expect(await undoCategoryOnDevice({ device, clientId: GIFTS })).toBe(
			"undone",
		);
		expect(undo).toHaveBeenCalledWith(
			{ token: "tok-create" },
			expect.objectContaining({
				context: { idempotencyKey: `${GIFTS}-undo-1` },
			}),
		);
		// The acked entry left the list: the person took it back.
		expect(await outbox.acked()).toEqual([]);
	});

	it("after the send, is refused while a write the phone holds files an expense under it", async () => {
		const create = jest.fn(async () => ({ undo: "tok-create", version: 0 }));
		const undo = jest.fn();
		const { device, outbox } = deviceWith(
			{ categories: { create, undo } },
			async () => booked(),
		);
		await createCategoryOnDevice(device, createBody);
		// The create was acked; an expense naming it waits in the outbox (nothing chained: the server has the category).
		await expenseNaming(outbox);
		expect(await undoCategoryOnDevice({ device, clientId: GIFTS })).toBe(
			"failed",
		);
		expect(undo).not.toHaveBeenCalled();
		expect((await outbox.acked())[0]?.clientId).toBe(GIFTS);
	});

	it("an edit is taken back through category.revert, and is refused while a write waits for it", async () => {
		const update = jest.fn(async () => ({ undo: "tok-edit", version: 8 }));
		const undo = jest.fn(async () => ({ id: GIFTS, redo: "r" }));
		const { device, outbox } = deviceWith(
			{ categories: { update, undo } },
			async () =>
				booked({
					categoryBase: { version: 7 },
					changes: [],
					changed: ["color"],
				}),
		);
		const out = await writeCategoryOnDevice({
			device,
			id: GIFTS,
			changes: { color: "red" },
			opened: seen(7),
		});
		const clientId = (out as { clientId: string }).clientId;
		// An expense chained to the edit (it took the edit's count default): refused.
		await expenseNaming(outbox, { chainOn: [clientId] });
		expect(await undoCategoryOnDevice({ device, clientId })).toBe("failed");
		expect(undo).not.toHaveBeenCalled();
		await outbox.discard(LUNCH);
		expect(await undoCategoryOnDevice({ device, clientId })).toBe("undone");
		expect(undo).toHaveBeenCalledWith({ token: "tok-edit" }, expect.anything());
	});
});

describe("a parked category entry parks what waits for it", () => {
	it("an expense that waits for a parked category is parked with it, whatever its own flush would have done", async () => {
		const create = jest.fn(async () => {
			throw problem(409, "conflict");
		});
		const { device, outbox } = deviceWith(
			{ categories: { create } },
			async () => booked(),
		);
		await createCategoryOnDevice(device, createBody);
		await outbox.enqueue({
			clientId: LUNCH,
			entity: "expenses",
			kind: "create",
			targetId: LUNCH,
			baseVersion: null,
			payload: { id: LUNCH, categoryId: GIFTS },
			chainOn: [GIFTS],
		});
		await flush(device);
		expect((await outbox.all()).map((e) => e.lastError)).toEqual([
			"conflict",
			PARKED_CATEGORY,
		]);
	});
});
