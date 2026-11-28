import type { DeviceBooking, NewOutboxEntry } from "./outbox";
import { createOutbox } from "./outbox";
import { PARKED_CATEGORY, PARKED_CHAIN_LOST } from "./outbox-chain";
import { createMemoryStore } from "./store";
import { flushOutbox, type Sender, type SendResult } from "./sync";

// A write that names a category the phone has not sent waits for that
// category's entry and parks with it. Entries here are the outbox's own shape;
// the sender is a stub that records the order things were sent in.

const NAME = "SENTINEL-CATEGORY-NAME-5d2e";
const GIFTS = "11111111-1111-4111-8111-111111111111";
const LUNCH = "22222222-2222-4222-8222-222222222222";

const categoryRow = (over: Record<string, unknown> = {}) => ({
	id: GIFTS,
	kind: "EXPENSE",
	color: "pink",
	icon: null,
	excludeByDefault: false,
	version: 0,
	...over,
});

const created = (over: Partial<NewOutboxEntry> = {}): NewOutboxEntry => ({
	clientId: GIFTS,
	entity: "categories",
	kind: "create",
	targetId: GIFTS,
	baseVersion: null,
	payload: { id: GIFTS, name: NAME, color: "pink" },
	device: {
		bookedAt: 1,
		// A caller that leaves the name on the row by mistake: the outbox drops it.
		changes: [
			{
				table: "categories",
				id: GIFTS,
				before: null,
				after: categoryRow({ name: NAME }) as never,
			},
		],
		changed: [],
	} as DeviceBooking,
	...over,
});

const lunch = (over: Partial<NewOutboxEntry> = {}): NewOutboxEntry => ({
	clientId: LUNCH,
	entity: "expenses",
	kind: "create",
	targetId: LUNCH,
	baseVersion: null,
	payload: { id: LUNCH, categoryId: GIFTS },
	chainOn: [GIFTS],
	...over,
});

const sendAll = (sent: string[], answers: Record<string, SendResult> = {}) =>
	(async (entry) => {
		sent.push(entry.clientId);
		return answers[entry.clientId] ?? { status: "sent", version: "0" };
	}) satisfies Sender;

describe("an entry that waits for a category entry", () => {
	it("is sent after it, and carries its chain through a restart", async () => {
		const store = createMemoryStore();
		const outbox = createOutbox(store, "a");
		await outbox.enqueue(created());
		await outbox.enqueue(lunch());
		const restarted = createOutbox(store, "a");
		expect((await restarted.all()).map((e) => e.chainOn)).toEqual([
			undefined,
			[GIFTS],
		]);
		const sent: string[] = [];
		await flushOutbox(restarted, sendAll(sent));
		expect(sent).toEqual([GIFTS, LUNCH]);
	});

	it("is not sent while the category entry is still to go, even when it is picked first", async () => {
		const outbox = createOutbox(createMemoryStore(), "a");
		// The dependent is older in the outbox than the entry it waits for: only the chain holds it back.
		await outbox.enqueue(lunch());
		await outbox.enqueue(created());
		const sent: string[] = [];
		await flushOutbox(outbox, sendAll(sent));
		expect(sent).toEqual([GIFTS, LUNCH]);
	});

	it("parks with a parked category (a name taken) and is never sent ahead of it", async () => {
		const outbox = createOutbox(createMemoryStore(), "a");
		await outbox.enqueue(created());
		await outbox.enqueue(lunch());
		const sent: string[] = [];
		const report = await flushOutbox(
			outbox,
			sendAll(sent, {
				[GIFTS]: { status: "conflict", reason: "conflict", http: 409 },
			}),
		);
		expect(sent).toEqual([GIFTS]);
		expect(report.conflicts).toBe(1);
		const [category, expense] = await outbox.all();
		expect(category).toMatchObject({
			state: "conflict",
			lastError: "conflict",
		});
		expect(expense).toMatchObject({
			state: "conflict",
			lastError: PARKED_CATEGORY,
		});
	});

	it("parks with the category on id_taken and on category_changed alike", async () => {
		for (const reason of ["id_taken", "category_changed"]) {
			const outbox = createOutbox(createMemoryStore(), "a");
			await outbox.enqueue(created());
			await outbox.enqueue(lunch());
			await flushOutbox(
				outbox,
				sendAll([], {
					[GIFTS]: { status: "conflict", reason, http: 409 },
				}),
			);
			expect((await outbox.all()).map((e) => e.lastError)).toEqual([
				reason,
				PARKED_CATEGORY,
			]);
		}
	});

	it("parks at once when the category entry is parked outside a flush", async () => {
		const outbox = createOutbox(createMemoryStore(), "a");
		await outbox.enqueue(created());
		await outbox.enqueue(lunch());
		await outbox.markConflict(GIFTS, "conflict");
		expect((await outbox.all()).map((e) => e.state)).toEqual([
			"conflict",
			"conflict",
		]);
		expect((await outbox.all())[1]?.lastError).toBe(PARKED_CATEGORY);
	});

	it("parks again on a try again while the category is still parked", async () => {
		const outbox = createOutbox(createMemoryStore(), "a");
		await outbox.enqueue(created());
		await outbox.enqueue(lunch());
		await outbox.markConflict(GIFTS, "conflict");
		// A plain requeue of the dependent alone puts it back in line...
		await outbox.requeue(LUNCH);
		expect((await outbox.all())[1]?.state).toBe("pending");
		const sent: string[] = [];
		await flushOutbox(outbox, sendAll(sent));
		// ...and the flush parks it with the category, sending neither.
		expect(sent).toEqual([]);
		expect((await outbox.all())[1]).toMatchObject({
			state: "conflict",
			lastError: PARKED_CATEGORY,
		});
	});

	it("goes back in line when the category does, and is sent after it", async () => {
		const outbox = createOutbox(createMemoryStore(), "a");
		await outbox.enqueue(created());
		await outbox.enqueue(lunch());
		await flushOutbox(
			outbox,
			sendAll([], { [GIFTS]: { status: "conflict", reason: "conflict" } }),
		);
		await outbox.requeue(GIFTS);
		const sent: string[] = [];
		await flushOutbox(outbox, sendAll(sent));
		expect(sent).toEqual([GIFTS, LUNCH]);
		expect(await outbox.all()).toEqual([]);
	});

	it("follows a re-based category entry: it waits for the new one and goes back in line", async () => {
		const outbox = createOutbox(createMemoryStore(), "a");
		await outbox.enqueue(created());
		await outbox.enqueue(lunch());
		await flushOutbox(
			outbox,
			sendAll([], { [GIFTS]: { status: "conflict", reason: "conflict" } }),
		);
		const next = "33333333-3333-4333-8333-333333333333";
		await outbox.replace(GIFTS, created({ clientId: next }));
		const [category, expense] = await outbox.all();
		expect(category).toMatchObject({ clientId: next, targetId: GIFTS });
		expect(expense).toMatchObject({ state: "pending", chainOn: [next] });
		const sent: string[] = [];
		await flushOutbox(outbox, sendAll(sent));
		expect(sent).toEqual([next, LUNCH]);
	});

	it("is parked as chain_lost when the category entry is discarded, and stays so", async () => {
		const outbox = createOutbox(createMemoryStore(), "a");
		await outbox.enqueue(created());
		await outbox.enqueue(lunch());
		await outbox.discard(GIFTS);
		const [expense] = await outbox.all();
		expect(expense).toMatchObject({
			state: "conflict",
			lastError: PARKED_CHAIN_LOST,
		});
		await outbox.requeue(LUNCH);
		// Back in line it is sent as it is: the category it names is not coming, and the server says so.
		expect((await outbox.all())[0]?.state).toBe("pending");
	});

	it("keeps its chain when a re-base replaces it", async () => {
		const outbox = createOutbox(createMemoryStore(), "a");
		await outbox.enqueue(created());
		await outbox.enqueue(lunch());
		const next = "44444444-4444-4444-8444-444444444444";
		await outbox.replace(LUNCH, lunch({ clientId: next, chainOn: undefined }));
		expect((await outbox.all()).at(-1)).toMatchObject({
			clientId: next,
			chainOn: [GIFTS],
		});
	});

	it("is sent at once when the category entry was already sent (nothing is in the way)", async () => {
		const outbox = createOutbox(createMemoryStore(), "a");
		await outbox.enqueue(created());
		await outbox.markSent(GIFTS, { version: "0", pull: 1 });
		await outbox.enqueue(lunch());
		const sent: string[] = [];
		await flushOutbox(outbox, sendAll(sent));
		expect(sent).toEqual([LUNCH]);
	});
});

describe("a category entry's persisted rows", () => {
	it("keep no name anywhere on the device booking, in either list, and the name stays in the payload only", async () => {
		const store = createMemoryStore();
		const outbox = createOutbox(store, "a");
		await outbox.enqueue(created());
		await outbox.enqueue(
			created({
				clientId: "55555555-5555-4555-8555-555555555555",
				kind: "update",
				baseVersion: { after: GIFTS },
				payload: { id: GIFTS, name: `${NAME}-renamed` },
				device: {
					bookedAt: 2,
					changes: [
						{
							table: "categories",
							id: GIFTS,
							before: categoryRow({ name: NAME }) as never,
							after: categoryRow({
								name: `${NAME}-renamed`,
								version: 1,
							}) as never,
						},
					],
					changed: ["name"],
				},
			}),
		);
		await outbox.markSent(GIFTS, { version: "0", pull: 1 });
		for (const entry of [...(await outbox.all()), ...(await outbox.acked())])
			for (const change of entry.device?.changes ?? [])
				for (const row of [change.before, change.after])
					if (row) expect(row).not.toHaveProperty("name");
		// The raw store: the name is only where the request body is (the payload).
		const keys = [
			...(await store.keys("outbox:")),
			...(await store.keys("acked:")),
		];
		expect(keys).toHaveLength(2);
		const raws = await Promise.all(
			keys.map(async (k) => [k, (await store.get(k)) ?? ""]),
		);
		for (const [, raw] of raws) {
			const parsed = JSON.parse(raw as string) as {
				device?: string;
				payload?: unknown;
			};
			expect(parsed.device ?? "").not.toContain(NAME);
			expect(JSON.stringify(parsed.payload ?? {})).toContain(NAME);
		}
	});

	it("an ack of a category stamps the next edit's before row with a number", async () => {
		const outbox = createOutbox(createMemoryStore(), "a");
		await outbox.enqueue(created());
		const edit = "66666666-6666-4666-8666-666666666666";
		await outbox.enqueue({
			clientId: edit,
			entity: "categories",
			kind: "update",
			targetId: GIFTS,
			baseVersion: { after: GIFTS },
			payload: { id: GIFTS, excludeByDefault: true },
			device: {
				bookedAt: 2,
				changes: [
					{
						table: "categories",
						id: GIFTS,
						before: categoryRow({ version: 0 }) as never,
						after: categoryRow({ version: 1, excludeByDefault: true }) as never,
					},
				],
				changed: ["excludeByDefault"],
			},
		});
		await outbox.markSent(GIFTS, { version: "0", pull: 1 });
		const [next] = await outbox.all();
		expect(next?.baseVersion).toBe("0");
		expect(next?.device?.changes[0]?.before).toMatchObject({ version: 0 });
	});
});
