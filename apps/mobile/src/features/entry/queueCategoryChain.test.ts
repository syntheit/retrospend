import type { RetrospendClient } from "@retrospend/api-client";
import type { BookedWrite } from "@retrospend/engine/device";
import { holdsCategory } from "@retrospend/engine/device";
import type { DeviceWrites } from "@/data/device-engine";
import { createOutbox } from "@/data/outbox";
import { createPendingSource } from "@/data/pendingSource";
import { createMemoryStore } from "@/data/store";
import {
	createTemplateOnDevice,
	editTemplateOnDevice,
} from "@/features/recurring/deviceTemplate";
import { undoCategoryOnDevice } from "@/features/settings/categories/deviceCategories";
import type { PendingWrite } from "./draft";
import {
	flushEntries,
	putBackInOutbox,
	queueExpenseChange,
	requeueEntry,
	saveEntry,
	takeFromOutbox,
} from "./queue";
import { apiTransport, forgetUndoTokens } from "./send";

// A write that names a category the phone has not sent waits for that
// category's entry. The booking names the entries when it was made; a write
// the device could not book (its category is parked, so the overlay does not
// hold it) asks the phone's lists. Every enqueue site that carries a category
// id is here: an expense create and edit, a shared expense or income create
// (never booked), a template create, and a put-back of a taken entry.

const CATEGORY = "11111111-1111-4111-8111-111111111111";
const ENTRY = "22222222-2222-4222-8222-222222222222";
const ID = "6f1d1c1e-5b0e-4f5c-9c33-0a4a1c0f8a11";

const mockWrites = jest.fn();
jest.mock("@/data/deviceWrites", () => ({ deviceWrites: () => mockWrites() }));
jest.mock("@/data/ids", () => ({
	newClientId: () => "00000000-0000-4000-8000-000000000009",
}));

const body = {
	id: ID,
	title: "Gift",
	amount: "20",
	currency: "USD",
	date: "2026-11-10",
	categoryId: CATEGORY,
};
const write = (entity: PendingWrite["entity"] = "expenses"): PendingWrite => ({
	entity,
	label: "Gift",
	body,
});

const booked = (over: Partial<BookedWrite> = {}): BookedWrite => ({
	bookedAt: 1,
	changes: [],
	changed: [],
	base: null,
	...over,
});

function writesWith(
	book: DeviceWrites["book"],
	chain: string[] = [],
): DeviceWrites & { chainOnCategory: jest.Mock } {
	return {
		book,
		refresh: jest.fn(async () => undefined),
		pullsBegun: () => 1,
		chainOnCategory: jest.fn(async () => chain),
	} as unknown as DeviceWrites & { chainOnCategory: jest.Mock };
}

const api = {} as RetrospendClient;
const open = () => createOutbox(createMemoryStore(), "scope");
const save = (outbox: ReturnType<typeof open>, w: PendingWrite) =>
	saveEntry({ outbox, api, transport: apiTransport(api), write: w, waitMs: 0 });

beforeEach(() => {
	forgetUndoTokens();
	mockWrites.mockReset();
});

describe("an expense create that names a category the phone has not sent", () => {
	it("takes the entries the booking named", async () => {
		const outbox = open();
		mockWrites.mockReturnValue(
			writesWith(async () => booked({ chainOn: [ENTRY] })),
		);
		await save(outbox, write());
		expect((await outbox.all())[0]?.chainOn).toEqual([ENTRY]);
	});

	it("asks the phone's lists when the booking was refused (a parked category is out of the overlay)", async () => {
		const outbox = open();
		const writes = writesWith(async () => null, [ENTRY]);
		mockWrites.mockReturnValue(writes);
		await save(outbox, write());
		expect(writes.chainOnCategory).toHaveBeenCalledWith(CATEGORY);
		expect((await outbox.all())[0]?.chainOn).toEqual([ENTRY]);
	});

	it("waits for nothing when no category entry is in the way", async () => {
		const outbox = open();
		mockWrites.mockReturnValue(writesWith(async () => booked()));
		await save(outbox, write());
		expect((await outbox.all())[0]).not.toHaveProperty("chainOn");
	});

	it("a shared expense and an income, which the device does not book, wait for it too", async () => {
		for (const entity of ["shared-expenses", "income"] as const) {
			const outbox = open();
			const book = jest.fn();
			mockWrites.mockReturnValue(writesWith(book, [ENTRY]));
			await save(outbox, write(entity));
			expect(book).not.toHaveBeenCalled();
			expect((await outbox.all())[0]?.chainOn).toEqual([ENTRY]);
		}
	});

	it("an entry with no category waits for nothing and asks nothing", async () => {
		const outbox = open();
		const writes = writesWith(async () => null, [ENTRY]);
		mockWrites.mockReturnValue(writes);
		await save(outbox, {
			...write(),
			body: { ...body, categoryId: undefined },
		});
		expect(writes.chainOnCategory).not.toHaveBeenCalled();
		expect((await outbox.all())[0]).not.toHaveProperty("chainOn");
	});

	it("a put-back of a taken entry keeps its chain", async () => {
		const outbox = open();
		mockWrites.mockReturnValue(
			writesWith(async () => booked({ chainOn: [ENTRY] })),
		);
		await save(outbox, write());
		const taken = await takeFromOutbox(outbox, ID);
		await putBackInOutbox(outbox, taken as never);
		expect((await outbox.all())[0]?.chainOn).toEqual([ENTRY]);
	});
});

describe("an expense edit that moves it into a category the phone has not sent", () => {
	it("takes the entries the booking named", async () => {
		const outbox = open();
		const writes = writesWith(async () =>
			booked({
				base: "2026-11-01T00:00:00.000Z",
				chainOn: [ENTRY],
				changed: ["categoryId"],
			}),
		);
		const out = await queueExpenseChange({
			outbox,
			writes,
			opened: "2026-11-01T00:00:00.000Z",
			change: { kind: "update", body },
		});
		expect(out.status).toBe("queued");
		expect((await outbox.all())[0]?.chainOn).toEqual([ENTRY]);
	});

	it("a delete names no category and waits for none", async () => {
		const outbox = open();
		const writes = writesWith(async () =>
			booked({ base: "2026-11-01T00:00:00.000Z" }),
		);
		await queueExpenseChange({
			outbox,
			writes,
			opened: "2026-11-01T00:00:00.000Z",
			change: { kind: "delete", id: ID },
		});
		expect((await outbox.all())[0]).not.toHaveProperty("chainOn");
		expect(writes.chainOnCategory).not.toHaveBeenCalled();
	});
});

describe("a template that is filed under a category the phone has not sent", () => {
	it("a create takes the entries the booking named", async () => {
		const outbox = open();
		const writes = writesWith(async () => booked({ chainOn: [ENTRY] }));
		const device = {
			api: {} as RetrospendClient,
			outbox,
			writes,
		} as unknown as Parameters<typeof createTemplateOnDevice>[0]["device"];
		await createTemplateOnDevice({
			device,
			id: ID,
			body: { name: "Gym", categoryId: CATEGORY } as never,
		});
		expect((await outbox.all())[0]).toMatchObject({
			entity: "recurring",
			chainOn: [ENTRY],
		});
	});

	it("an edit that names a category takes them too", async () => {
		const outbox = open();
		const writes = writesWith(async () =>
			booked({ base: "2026-11-01T00:00:00.000Z", chainOn: [ENTRY] }),
		);
		const device = {
			api: {} as RetrospendClient,
			outbox,
			writes,
		} as unknown as Parameters<typeof createTemplateOnDevice>[0]["device"];
		await editTemplateOnDevice({
			device,
			id: ID,
			patch: { categoryId: CATEGORY } as never,
			opened: "2026-11-01T00:00:00.000Z",
			title: "Gym",
		});
		expect((await outbox.all())[0]).toMatchObject({
			kind: "update",
			chainOn: [ENTRY],
		});
	});
});

const category = (id = ENTRY) => ({
	clientId: id,
	entity: "categories",
	kind: "create" as const,
	targetId: CATEGORY,
	baseVersion: null,
	payload: { id: CATEGORY, name: "Gifts", color: "pink" },
});

describe("a write saved before the engine is up", () => {
	it("waits for a parked category entry: the outbox's own entries need no engine", async () => {
		const outbox = open();
		await outbox.enqueue(category());
		await outbox.markConflict(ENTRY, "conflict");
		// App start or a disposed engine: the one door answers null.
		mockWrites.mockReturnValue(null);
		for (const entity of ["expenses", "shared-expenses", "income"] as const) {
			const into = open();
			await into.enqueue(category());
			await into.markConflict(ENTRY, "conflict");
			await save(into, write(entity));
			expect((await into.all()).at(-1)).toMatchObject({
				chainOn: [ENTRY],
				// The save's own flush parked it with the category, never sent it ahead.
				state: "conflict",
				lastError: "category_parked",
			});
		}
	});

	it("waits for an open category entry too, and for none when there is none", async () => {
		const outbox = open();
		await outbox.enqueue(category());
		mockWrites.mockReturnValue(null);
		await save(outbox, write());
		expect((await outbox.all()).at(-1)?.chainOn).toEqual([ENTRY]);
		const empty = open();
		await save(empty, write());
		expect((await empty.all())[0]).not.toHaveProperty("chainOn");
	});

	it("takes the outbox's entries and the engine's together: either one's entry is waited for", async () => {
		const outbox = open();
		await outbox.enqueue(category());
		const OTHER = "55555555-5555-4555-8555-555555555555";
		mockWrites.mockReturnValue(
			writesWith(async () => booked({ chainOn: [OTHER] })),
		);
		await save(outbox, write());
		expect((await outbox.all()).at(-1)?.chainOn).toEqual([ENTRY, OTHER]);
	});

	it("a template edit and a delete-free expense edit wait the same way", async () => {
		const outbox = open();
		await outbox.enqueue(category());
		const writes = writesWith(async () =>
			booked({ base: "2026-11-01T00:00:00.000Z" }),
		);
		await queueExpenseChange({
			outbox,
			writes,
			opened: "2026-11-01T00:00:00.000Z",
			change: { kind: "update", body },
		});
		expect((await outbox.all()).at(-1)?.chainOn).toEqual([ENTRY]);
	});
});

describe("alone on the outbox", () => {
	/** A device whose held-rows check reads the phone's own lists, as the engine's does. */
	function deviceOver(
		outbox: ReturnType<typeof open>,
		book: DeviceWrites["book"],
	) {
		const pending = createPendingSource(outbox);
		const writes = {
			book,
			refresh: async () => pending.refresh(),
			pullsBegun: () => 1,
			chainOnCategory: async () => [],
			categoryHeld: async (id: string) => {
				await pending.refresh();
				return holdsCategory(pending.entries(), id);
			},
		} as unknown as DeviceWrites;
		mockWrites.mockReturnValue(writes);
		return { api, outbox, writes, categoryWrites: true };
	}

	it("an Undo of the category cannot slip between a save's booking and its enqueue", async () => {
		const outbox = open();
		await outbox.enqueue(category());
		let release: (b: BookedWrite) => void = () => undefined;
		const device = deviceOver(
			outbox,
			() => new Promise<BookedWrite>((resolve) => (release = resolve)),
		);
		const saving = save(outbox, write());
		await new Promise((r) => setTimeout(r, 0));
		// The save is mid-booking: the Undo starts now.
		const undoing = undoCategoryOnDevice({ device, clientId: ENTRY });
		await new Promise((r) => setTimeout(r, 0));
		release(booked());
		await saving;
		// The expense went in first, so the Undo met a dependent and was refused.
		expect(await undoing).toBe("failed");
		expect((await outbox.all()).map((e) => e.clientId)).toEqual([ENTRY, ID]);
		expect((await outbox.all())[1]?.chainOn).toEqual([ENTRY]);
	});

	it("a Try again's requeue waits for a flush in progress: never between its read and its park", async () => {
		const outbox = open();
		await outbox.enqueue({
			clientId: "x1",
			entity: "expenses",
			kind: "create",
			targetId: "x1",
			baseVersion: null,
			payload: { id: "x1" },
		});
		await outbox.enqueue(category());
		await outbox.markConflict(ENTRY, "conflict");
		await outbox.enqueue({
			clientId: ID,
			entity: "expenses",
			kind: "create",
			targetId: ID,
			baseVersion: null,
			payload: { id: ID, categoryId: CATEGORY },
			chainOn: [ENTRY],
		});
		await outbox.markConflict(ENTRY, "conflict");
		mockWrites.mockReturnValue(null);
		let release: () => void = () => undefined;
		const sending = new Promise<void>((resolve) => (release = resolve));
		const transport = {
			dispatch: async () => {
				await sending;
				return { undo: "", version: "2026-11-01T00:00:00.000Z" };
			},
			undo: async () => undefined,
		};
		const flushing = flushEntries(outbox, api, transport);
		await new Promise((r) => setTimeout(r, 0));
		const requeued = requeueEntry(outbox, ENTRY);
		await new Promise((r) => setTimeout(r, 0));
		// Mid-flush: the category is still parked.
		expect((await outbox.all()).find((e) => e.clientId === ENTRY)?.state).toBe(
			"conflict",
		);
		release();
		await flushing;
		await requeued;
		const after = await outbox.all();
		expect(after.map((e) => [e.clientId, e.state])).toEqual([
			[ENTRY, "pending"],
			[ID, "pending"],
		]);
	});
});
