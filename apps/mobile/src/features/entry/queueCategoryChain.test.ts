import type { RetrospendClient } from "@retrospend/api-client";
import type { BookedWrite } from "@retrospend/engine/device";
import type { DeviceWrites } from "@/data/device-engine";
import { createOutbox } from "@/data/outbox";
import { createMemoryStore } from "@/data/store";
import {
	createTemplateOnDevice,
	editTemplateOnDevice,
} from "@/features/recurring/deviceTemplate";
import type { PendingWrite } from "./draft";
import {
	putBackInOutbox,
	queueExpenseChange,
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
