import type { DeviceBooking, NewOutboxEntry } from "./outbox";
import { createOutbox } from "./outbox";
import {
	PARKED_CATEGORY,
	PARKED_CHAIN_LOST,
	PARKED_DISCARDING,
	parkedReplacedBy,
} from "./outbox-chain";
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

describe("an entry parked for its category is never stranded", () => {
	it("goes back in line at the next flush when the category was put back in line under it (the interleaving: requeue, then the park)", async () => {
		const outbox = createOutbox(createMemoryStore(), "a");
		await outbox.enqueue(created());
		await outbox.enqueue(lunch());
		await outbox.markConflict(GIFTS, "conflict");
		// Try again on the category runs, then a flush that had read it as parked parks the dependent.
		await outbox.requeue(GIFTS);
		await outbox.markConflict(LUNCH, PARKED_CATEGORY);
		expect((await outbox.all())[1]).toMatchObject({
			state: "conflict",
			lastError: PARKED_CATEGORY,
		});
		const sent: string[] = [];
		await flushOutbox(outbox, sendAll(sent));
		expect(sent).toEqual([GIFTS, LUNCH]);
		expect(await outbox.all()).toEqual([]);
	});

	it("goes back in line when a restart cut the put-back short: the category pending, the dependent still parked", async () => {
		const store = createMemoryStore();
		const first = createOutbox(store, "a");
		await first.enqueue(created());
		await first.enqueue(lunch());
		await first.markConflict(GIFTS, "conflict");
		// The crash: the category's own write landed, the waiters' did not.
		const [key] = await store.keys("outbox:a:");
		const raw = JSON.parse((await store.get(key as string)) as string);
		await store.set(
			key as string,
			JSON.stringify({ ...raw, state: "pending", lastError: null }),
		);
		const restarted = createOutbox(store, "a");
		const sent: string[] = [];
		await flushOutbox(restarted, sendAll(sent));
		expect(sent).toEqual([GIFTS, LUNCH]);
	});

	it("stays parked while its category is still parked, and is put back in line only when none of its categories is", async () => {
		const outbox = createOutbox(createMemoryStore(), "a");
		const OTHER = "99999999-9999-4999-8999-999999999999";
		await outbox.enqueue(created());
		await outbox.enqueue(created({ clientId: OTHER, targetId: OTHER }));
		await outbox.enqueue(lunch({ chainOn: [GIFTS, OTHER] }));
		await outbox.markConflict(GIFTS, "conflict");
		await outbox.markConflict(OTHER, "conflict");
		await outbox.requeue(GIFTS);
		// OTHER is still parked: the dependent waits for it.
		await outbox.markConflict(LUNCH, PARKED_CATEGORY);
		const sent: string[] = [];
		await flushOutbox(outbox, sendAll(sent));
		expect(sent).toEqual([GIFTS]);
		expect(
			(await outbox.all()).find((e) => e.clientId === LUNCH),
		).toMatchObject({ state: "conflict", lastError: PARKED_CATEGORY });
	});

	it("never puts back an entry the server refused for its own reason", async () => {
		const outbox = createOutbox(createMemoryStore(), "a");
		await outbox.enqueue(lunch({ chainOn: undefined }));
		await outbox.markConflict(LUNCH, "bad_request");
		const sent: string[] = [];
		await flushOutbox(outbox, sendAll(sent));
		expect(sent).toEqual([]);
	});
});

describe("a restart that cut a re-base or a discard short, with an entry waiting for the category", () => {
	const NEXT = "33333333-3333-4333-8333-333333333333";

	/** The state a crash leaves in `replace`: the old entry parked as replaced, the new one written in its slot, the waiter not yet moved. */
	async function crashedReplace(waiterState: "conflict" | "pending") {
		const store = createMemoryStore();
		const first = createOutbox(store, "a");
		await first.enqueue(created());
		await first.enqueue(lunch());
		if (waiterState === "conflict") await first.markConflict(GIFTS, "conflict");
		const [key] = await store.keys("outbox:a:");
		const raw = JSON.parse((await store.get(key as string)) as string);
		await store.set(
			key as string,
			JSON.stringify({
				...raw,
				state: "conflict",
				lastError: parkedReplacedBy(NEXT),
			}),
		);
		await store.set(
			(key as string).replace(`:${GIFTS}`, `:${NEXT}`),
			JSON.stringify({
				...raw,
				clientId: NEXT,
				state: "pending",
				lastError: null,
			}),
		);
		return store;
	}

	it("moves the waiter to the replacement and puts it back in line, once the first operation of the new run finishes the replace", async () => {
		const store = await crashedReplace("conflict");
		const restarted = createOutbox(store, "a");
		const all = await restarted.all();
		expect(all.map((e) => e.clientId)).toEqual([NEXT, LUNCH]);
		// Waits for the replacement, not for the entry that is gone, and is back in line.
		expect(all[1]).toMatchObject({ state: "pending", chainOn: [NEXT] });
		const sent: string[] = [];
		await flushOutbox(restarted, sendAll(sent));
		expect(sent).toEqual([NEXT, LUNCH]);
	});

	it("moves a waiter that was not parked too, without parking it", async () => {
		const restarted = createOutbox(await crashedReplace("pending"), "a");
		expect((await restarted.all())[1]).toMatchObject({
			state: "pending",
			chainOn: [NEXT],
		});
	});

	it("parks the waiter chain_lost when a discard was cut short", async () => {
		const store = createMemoryStore();
		const first = createOutbox(store, "a");
		await first.enqueue(created());
		await first.enqueue(lunch());
		const [key] = await store.keys("outbox:a:");
		const raw = JSON.parse((await store.get(key as string)) as string);
		await store.set(
			key as string,
			JSON.stringify({
				...raw,
				state: "conflict",
				lastError: PARKED_DISCARDING,
			}),
		);
		const restarted = createOutbox(store, "a");
		const all = await restarted.all();
		expect(all.map((e) => e.clientId)).toEqual([LUNCH]);
		expect(all[0]).toMatchObject({
			state: "conflict",
			lastError: PARKED_CHAIN_LOST,
		});
	});
});
