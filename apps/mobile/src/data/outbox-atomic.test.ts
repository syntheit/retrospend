import { join } from "node:path";
import { type CipherFake, cipherFake } from "../../test/cipherFake";
import { nodeDriver, removeDir, tempDir } from "../../test/nodeSqlite";
import { createDeviceStore, DURABLE_FILE } from "./device-store";
import type { SqlDriver } from "./engine-db/driver";
import { closeQuietly } from "./engine-db/open";
import type { NewOutboxEntry, Outbox } from "./outbox";
import { createOutbox } from "./outbox";
import { bookedRow, booking, confirm, create, edit } from "./outboxFixtures";
import { createMemoryStore, ValueDamaged } from "./store";
import { flushOutbox } from "./sync";

// One change to the queue is one write to the disk: whatever fails or dies in
// the middle, the queue is as it was before or as it is after. And a row on a
// damaged page is the only one that suffers for it.

const SCOPE = "s";
const T1 = "2026-10-15T15:00:01.000Z";
const T2 = "2026-10-15T15:00:02.000Z";
const rowOf = (seq: number, id: string) =>
	`outbox:${SCOPE}:${String(seq).padStart(10, "0")}:${id}`;

let dir: string;
beforeEach(() => {
	dir = tempDir();
});
afterEach(() => removeDir(dir));

/** The outbox as a new start of the app opens it. */
const start = ({ deps }: Pick<CipherFake, "deps">) =>
	createOutbox(
		createDeviceStore(deps, {
			allowPlain: false,
			process: 1,
			report: () => undefined,
		}).store,
		SCOPE,
		() => new Date(T1),
	);

const states = async (outbox: Outbox) =>
	(await outbox.all()).map((e) => [e.clientId, e.state, e.lastError]);

/** A flush whose server takes everything; answers what was sent. */
async function flush(outbox: Outbox) {
	const sent: string[] = [];
	await flushOutbox(outbox, async (e) => {
		sent.push(e.clientId);
		return { status: "sent", version: T2 };
	});
	return sent;
}

/** `entries` queued in order, with the row of one of them unable to take a write from the next start on. */
async function withDamaged(at: number, entries: NewOutboxEntry[]) {
	const phone = cipherFake(dir);
	const before = start(phone);
	for (const entry of entries) await before.enqueue(entry);
	phone.damage(
		DURABLE_FILE,
		rowOf(at, entries[at - 1]?.clientId ?? ""),
		"stuck",
	);
	return { phone, outbox: start(phone) };
}

describe("a row that cannot be written", () => {
	const device = booking("a", null, bookedRow("a"));
	const chain = [create("a", device), edit("b", "a", { after: "a" })];

	it("does not hold back the ack of the entry it waits for, and is the one listed", async () => {
		const { phone, outbox } = await withDamaged(2, chain);
		expect(await flush(outbox)).toEqual(["a"]);
		expect(await states(outbox)).toEqual([["b", "pending", "unwritable"]]);
		expect((await outbox.acked()).map((e) => e.clientId)).toEqual(["a"]);
		// Neither is sent again, in this run or the next.
		expect(await flush(outbox)).toEqual([]);
		expect(await flush(start(phone))).toEqual([]);
		await outbox.discard("b");
		expect(await outbox.all()).toEqual([]);
	});

	it("does not hold back the discard of the entry it waits for", async () => {
		const { outbox } = await withDamaged(2, chain);
		await outbox.discard("a");
		expect(await states(outbox)).toEqual([["b", "pending", "unwritable"]]);
		expect(await flush(outbox)).toEqual([]);
	});

	it("does not hold back the refusal, or the return, of the category it waits for", async () => {
		const { outbox } = await withDamaged(2, [
			create("c"),
			{ ...create("a"), chainOn: ["c"] },
		]);
		await outbox.markConflict("c", "conflict");
		const waiting = ["a", "pending", "unwritable"];
		expect(await states(outbox)).toEqual([
			["c", "conflict", "conflict"],
			waiting,
		]);
		await outbox.requeue("c");
		expect(await states(outbox)).toEqual([["c", "pending", null], waiting]);
	});

	it("stops a rewrite or a re-base it should have been parked by: nothing changed, and it is the one listed", async () => {
		const { outbox } = await withDamaged(2, chain);
		const left = [
			["a", "pending", null],
			["b", "pending", "unwritable"],
		];
		await expect(outbox.rewrite(create("a"))).rejects.toThrow("changed");
		expect(await states(outbox)).toEqual(left);
		await expect(outbox.replace("a", create("a2"))).rejects.toThrow("changed");
		expect(await states(outbox)).toEqual(left);
	});

	it("says the server may have an entry whose send began, and nothing of the kind for one that never left", async () => {
		const { outbox } = await withDamaged(1, [create("a")]);
		await flush(outbox);
		expect(await states(outbox)).toEqual([["a", "pending", "unwritable"]]);
		const { outbox: sent } = await withDamaged(1, [
			{ ...create("a"), attempts: 1 },
		]);
		await flush(sent);
		expect(await states(sent)).toEqual([["a", "pending", "unwritable_sent"]]);
	});

	it("is no longer listed as such once it is written again", async () => {
		const { phone, outbox } = await withDamaged(1, [create("a")]);
		await flush(outbox);
		const [taken] = await outbox.all();
		await outbox.discard("a");
		// The person undid the delete.
		await outbox.enqueue(taken as NewOutboxEntry);
		expect(await states(outbox)).toEqual([["a", "pending", null]]);
		expect(await flush(outbox)).toEqual(["a"]);
		expect(await start(phone).all()).toEqual([]);
	});

	it("nor once the same row takes a write after all", async () => {
		const store = createMemoryStore();
		const outbox = createOutbox(store, SCOPE);
		await outbox.enqueue(create("a"));
		jest
			.spyOn(store, "commit")
			.mockRejectedValueOnce(new ValueDamaged(rowOf(1, "a")));
		await expect(outbox.markSending("a")).rejects.toThrow(ValueDamaged);
		expect(await states(outbox)).toEqual([["a", "pending", "unwritable"]]);
		await outbox.markSending("a");
		expect(await states(outbox)).toEqual([["a", "sending", null]]);
	});

	it("is listed as unreadable once it cannot be read either", async () => {
		const { phone, outbox } = await withDamaged(1, [create("a")]);
		await flush(outbox);
		phone.damage(DURABLE_FILE, rowOf(1, "a"), "error");
		expect(await states(outbox)).toEqual([["a", "conflict", "unreadable"]]);
	});

	it("is no trouble when it is the count: new entries still go last, in order", async () => {
		const { phone } = await withDamaged(1, [create("z")]);
		phone.damage(DURABLE_FILE, `outboxSeq:${SCOPE}`, "stuck");
		const outbox = start(phone);
		for (const id of ["y", "x"]) await outbox.enqueue(create(id));
		expect((await outbox.all()).map((e) => e.clientId)).toEqual([
			"z",
			"y",
			"x",
		]);
	});
});

describe("one change to the queue", () => {
	const booked = (id: string) => booking(id, null, bookedRow(id));
	/** A category, a create filed under it with two edits after it, a poster's two, and two acked writes. */
	async function filled() {
		const phone = cipherFake(dir);
		const outbox = start(phone);
		const poster = { origin: "poster" as const };
		for (const entry of [
			create("k1", booked("k1")),
			create("k2", booked("k2")),
			create("c"),
			{ ...create("a", booked("a")), chainOn: ["c"] },
			edit("b", "a", { after: "a" }),
			edit("d", "a", { after: "b" }),
			confirm("p1", "t", T1, poster),
			confirm("p2", "t", { after: "p1" }, poster),
			confirm("p3", "t", { after: "p2" }, poster),
		])
			await outbox.enqueue(entry);
		for (const id of ["k1", "k2"]) await outbox.markSent(id, { version: T1 });
		return phone;
	}
	/** The rows of the file itself. */
	function onDisk() {
		const file = nodeDriver(join(dir, DURABLE_FILE));
		const rows = file.all("SELECT key, value FROM storage ORDER BY key");
		file.close();
		return rows;
	}

	it.each<[string, (o: Outbox) => Promise<unknown>, string[]]>([
		[
			"replace",
			(o) => o.replace("a", { ...create("a2"), chainOn: ["c"] }),
			["c", "a2", "b!", "d!", "p1", "p2", "p3"],
		],
		[
			"rewrite",
			(o) => o.rewrite({ ...create("a"), chainOn: ["c"] }),
			["c", "a", "b!", "d", "p1", "p2", "p3"],
		],
		["discard", (o) => o.discard("a"), ["c", "b!", "d", "p1", "p2", "p3"]],
		[
			"markSent",
			(o) => o.markSent("a", { version: T2 }),
			["c", "b", "d", "p1", "p2", "p3"],
		],
		[
			"markConflict",
			(o) => o.markConflict("c", "conflict"),
			["c!", "a!", "b", "d", "p1", "p2", "p3"],
		],
		["dropRetired", (o) => o.dropRetired("p1"), ["c", "a", "b", "d"]],
		[
			"enqueue",
			(o) => o.enqueue(create("n")),
			["c", "a", "b", "d", "p1", "p2", "p3", "n"],
		],
		[
			"enqueue instead of another",
			(o) => o.enqueue(create("n"), "a"),
			["c", "b!", "d", "p1", "p2", "p3", "n"],
		],
		[
			"retire",
			(o) => o.retire(["k1", "k2"]),
			["c", "a", "b", "d", "p1", "p2", "p3"],
		],
		["clear", (o) => o.clear("drop"), []],
	])(
		"%s lands whole or not at all, whichever statement the app dies at",
		async (_name, change, after) => {
			const phone = await filled();
			const before = onDisk();
			let dieAt = 0;
			for (let done = false; !done; ) {
				dieAt += 1;
				let steps = 0;
				const open: SqlDriver[] = [];
				const dying = {
					...phone.deps,
					openFile: (name: string): SqlDriver => {
						const driver = phone.deps.openFile(name);
						open.push(driver);
						return {
							...driver,
							runAsync: async (sql, params) => {
								steps += 1;
								if (steps >= dieAt) throw new Error("died");
								await driver.runAsync(sql, params);
							},
						};
					},
				};
				done = await change(start({ deps: dying })).then(
					() => true,
					() => false,
				);
				for (const driver of open) closeQuietly(driver);
				if (!done) expect(onDisk()).toEqual(before);
			}
			// BEGIN, at least two rows, COMMIT.
			expect(dieAt).toBeGreaterThan(4);
			expect(
				(await start(phone).all()).map(
					(e) => e.clientId + (e.state === "conflict" ? "!" : ""),
				),
			).toEqual(after);
		},
	);

	it("requeue brings back what parked with it in the same step", async () => {
		const { deps } = await filled();
		const { store } = createDeviceStore(deps, {
			allowPlain: false,
			process: 1,
			report: () => undefined,
		});
		const outbox = createOutbox(store, SCOPE);
		await outbox.markConflict("c", "conflict");
		const parked = await states(outbox);
		jest.spyOn(store, "commit").mockRejectedValueOnce(new Error("locked"));
		await expect(outbox.requeue("c")).rejects.toThrow("locked");
		expect(await states(outbox)).toEqual(parked);
		await outbox.requeue("c");
		expect((await states(outbox)).slice(0, 2)).toEqual([
			["c", "pending", null],
			["a", "pending", null],
		]);
	});

	it("a rewrite keeps nothing of the old body: no sealed request, no booking", async () => {
		const outbox = start(await filled());
		await outbox.seal("a", "ab12");
		await outbox.rewrite(create("a"));
		const entry = (await outbox.all()).find((e) => e.clientId === "a");
		expect(entry).not.toHaveProperty("sealed");
		expect(entry).not.toHaveProperty("device");
	});
});

describe("what an older build left half done", () => {
	/** A re-base stopped after it wrote the new entry in the old one's place: the edit behind it still waits for the old one. */
	async function halfReplaced() {
		const phone = cipherFake(dir);
		const { store } = createDeviceStore(phone.deps, {
			allowPlain: false,
			process: 1,
			report: () => undefined,
		});
		const before = createOutbox(store, SCOPE);
		await before.enqueue(edit("u1", "e", T1));
		await before.enqueue(edit("u2", "e", { after: "u1" }));
		const old = (await store.get(rowOf(1, "u1"))) ?? "";
		await store.set(rowOf(1, "u1b"), old.replace('"u1"', '"u1b"'));
		await before.markConflict("u1", "replaced:u1b");
		return phone;
	}

	it("is finished: the new entry goes, the edit behind it is parked", async () => {
		const outbox = start(await halfReplaced());
		expect(await states(outbox)).toEqual([
			["u1b", "pending", null],
			["u2", "conflict", "expense_changed"],
		]);
		expect(await flush(outbox)).toEqual(["u1b"]);
	});

	it("is finished although the edit behind it cannot be written", async () => {
		const phone = await halfReplaced();
		phone.damage(DURABLE_FILE, rowOf(2, "u2"), "stuck");
		const outbox = start(phone);
		expect(await states(outbox)).toEqual([
			["u1b", "pending", null],
			["u2", "pending", "unwritable"],
		]);
		expect(await flush(outbox)).toEqual(["u1b"]);
	});

	it("is not finished by a new entry that cannot be read: the old one stays", async () => {
		const phone = await halfReplaced();
		phone.damage(DURABLE_FILE, rowOf(1, "u1b"));
		expect((await states(start(phone)))[0]).toEqual([
			"u1",
			"conflict",
			"replaced:u1b",
		]);
	});

	it("is tried again after a passing error, and nothing is read as final before", async () => {
		const store = createMemoryStore();
		const before = createOutbox(store, SCOPE);
		await before.enqueue(create("a"));
		await before.markConflict("a", "discarding");
		const next = createOutbox(store, SCOPE);
		jest.spyOn(store, "commit").mockRejectedValueOnce(new Error("locked"));
		await expect(next.all()).rejects.toThrow("locked");
		expect(await next.all()).toEqual([]);
	});
});

describe("the store's commit", () => {
	const open = () =>
		createDeviceStore(cipherFake(dir).deps, {
			allowPlain: false,
			process: 1,
			report: () => undefined,
		}).store;

	it("refuses keys of the two files together, and writes neither", async () => {
		const store = open();
		await expect(
			store.commit([
				["outbox:1", "a"],
				["cache:1", "b"],
			]),
		).rejects.toThrow("one file");
		expect(await store.keys("outbox:")).toEqual([]);
		expect(await store.keys("cache:")).toEqual([]);
	});

	it.each([
		["on disk", open],
		["in memory", createMemoryStore],
	])("sets and deletes, %s", async (_where, make) => {
		const store = make();
		await store.set("a", "1");
		await store.commit([
			["a", null],
			["b", "2"],
			["c", "3"],
		]);
		await store.commit([]);
		expect(await store.keys("")).toEqual(["b", "c"]);
		expect(await store.get("b")).toBe("2");
	});

	it("a full disk halfway changes nothing, and the next write is kept", async () => {
		const { deps } = cipherFake(dir);
		let room = Number.POSITIVE_INFINITY;
		const openFile = (name: string): SqlDriver => {
			const driver = deps.openFile(name);
			return {
				...driver,
				runAsync: async (sql, params) => {
					if (sql.startsWith("INSERT") && room-- === 0)
						throw Object.assign(new Error("full"), { errcode: 13 });
					await driver.runAsync(sql, params);
				},
			};
		};
		const launch = () =>
			createDeviceStore(
				{ ...deps, openFile },
				{ allowPlain: false, process: 1, report: () => undefined },
			).store;
		const store = launch();
		await store.set("a", "old");
		room = 1;
		await expect(
			store.commit([
				["a", "new"],
				["b", "new"],
			]),
		).rejects.toThrow("full");
		room = Number.POSITIVE_INFINITY;
		expect(await store.get("a")).toBe("old");
		await store.set("c", "kept");
		expect(await launch().keys("")).toEqual(["a", "c"]);
	});

	it("names the damaged key, and changes nothing", async () => {
		const phone = cipherFake(dir);
		const { store } = createDeviceStore(phone.deps, {
			allowPlain: false,
			process: 1,
			report: () => undefined,
		});
		for (const key of ["a", "b", "c"]) await store.set(key, "old");
		phone.damage(DURABLE_FILE, "b");
		await expect(
			store.commit([
				["a", "new"],
				["b", "new"],
				["c", null],
			]),
		).rejects.toMatchObject({ name: "ValueDamaged", key: "b" });
		expect(await store.get("a")).toBe("old");
		expect(await store.get("c")).toBe("old");
	});
});
