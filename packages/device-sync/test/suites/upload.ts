/** Turning on: every row sealed and uploaded, resumed after a failure, and read back. */
import {
	recordKey,
	toWireRow,
	type WireRecord,
	type WireRow,
} from "@retrospend/api-contract/protection-rows";
import {
	VAULT_MAX_BATCH_BYTES,
	type VaultWriteDto,
} from "@retrospend/api-contract/vault";
import { rowPrint, rowsDigest } from "@retrospend/crypto";
import { describe, expect, it } from "vitest";
import { newPeriod, UploadError, uploadAll } from "../../src";
import { VaultFailure } from "../../src/network";
import { headId, openWire, recordId } from "../../src/records";
import { type NewWorld, ok, p, type World } from "../world";

const digest = (rows: readonly WireRecord[]) =>
	rowsDigest(
		p,
		rows.map((r) => rowPrint(p, recordKey(r), toWireRow(r.table, r.row))),
	);
/**
 * A test that fills the vault in two uploads seals and opens some 25 MB several
 * times, the least that needs a second upload, mostly in the sealed format's
 * own code. Over the real routes one took 39 s on GitHub and another time 61 s.
 */
const TWO_UPLOADS = 120_000;
/** Rows of almost 1 MB each: 27 fit in an upload. */
function many(w: World, count: number): WireRecord[] {
	const lunch = w.rows.find((r) => r.table === "Expense")?.row as WireRow;
	return [
		...w.rows,
		...Array.from({ length: count }, (_, n) => ({
			table: "Expense" as const,
			row: {
				...lunch,
				id: `${w.id.lunch.slice(0, 24)}${String(n).padStart(12, "0")}`,
				description: "x".repeat(900_000),
			},
		})),
	];
}

export function uploadSuite(newWorld: NewWorld) {
	it(
		"empties the vault, uploads every row in batches, and reads all of it back; one that failed at any batch starts over",
		async () => {
			const w = await newWorld();
			w.backend.pageSize = 500;
			const rows = many(w, 28);
			const { writes, empty } = w.vault;
			const sent: (number | "empty")[] = [];
			let calls = 0;
			w.baseHost.vault = {
				...w.vault,
				empty: async () => {
					sent.push("empty");
					return empty();
				},
				writes: async (batch) => {
					calls++;
					// The second never leaves; the fourth arrives and its answer is lost.
					if (calls === 2) throw new Error("offline");
					sent.push(batch.writes.length);
					await writes(batch);
					if (calls === 4) throw new Error("the connection dropped");
					return {};
				},
			};
			await expect(w.upload(rows)).rejects.toThrow();
			await expect(w.upload(rows)).rejects.toThrow();
			const up = await w.upload(rows);
			const [first, second] = [sent[1] as number, sent[4] as number];
			// Each row once, and the head at the end.
			expect(first + second).toBe(rows.length + 1);
			expect(sent).toEqual([
				...["empty", first],
				...["empty", first, second],
				...["empty", first, second],
			]);
			expect(up).toMatchObject({
				digest: digest(rows),
				head: { version: 1 },
			});
			expect(up.rows).toHaveLength(rows.length);
			expect(
				await up.store.read({
					route: ["accounts", "balance"],
					input: { id: w.id.cash },
				}),
			).toEqual({
				ok: true,
				value: "1000",
			});
		},
		TWO_UPLOADS,
	);

	it("an upload run again seals the rows of now, and a row that is gone since is not there", async () => {
		const w = await newWorld();
		await w.upload();
		const rows = w.rows
			.filter((r) => r.table !== "RecurringTemplate")
			.map((r) =>
				r.table === "Expense"
					? { ...r, row: { ...r.row, title: "Dinner" } }
					: r,
			);
		const up = await w.upload(rows);
		expect(up).toMatchObject({
			digest: digest(rows),
			head: { version: 1 },
		});
		expect(up.rows).toHaveLength(rows.length);
		// The rows and the head, and no word of the one that is gone.
		expect(await w.pulled()).toHaveLength(rows.length + 1);
		const [a] = [await w.fresh()];
		expect(Object.keys(await a.rows())).toHaveLength(rows.length);
		ok(
			await a.store.read({
				route: ["expenses", "get"],
				input: { id: w.id.lunch },
			}),
		);
	});

	it.each(["damaged", "of another period", "of a row that is gone"] as const)(
		"what a try that was stopped left is in nobody's way: %s",
		async (what) => {
			const w = await newWorld();
			await w.upload(w.rows, newPeriod(p));
			const lunch = recordId(p, w.keys, "Expense", w.id.lunch);
			if (what === "damaged")
				for (const { id } of await w.pulled()) await w.backend.damage(id);
			if (what === "of a row that is gone") await w.backend.damage(lunch);
			const rows =
				what === "of a row that is gone"
					? w.rows.filter((r) => r.table !== "Expense")
					: w.rows;
			const period = newPeriod(p);
			expect((await w.upload(rows, period)).digest).toBe(digest(rows));
			const a = await w.fresh();
			expect(await a.store.period.known()).toEqual({ secret: period, head: 1 });
			expect(await a.issues()).toEqual([]);
		},
	);

	it("an emptying that was not answered ends it, with nothing uploaded and with the host's own error", async () => {
		const w = await newWorld();
		await w.upload();
		const before = await w.pulled();
		const why = new Error("The host knows");
		w.baseHost.vault = {
			...w.vault,
			empty: async () => {
				throw why;
			},
			writes: async () => {
				throw new Error("Nothing may be uploaded");
			},
		};
		expect(await failure(w)).toBe(why);
		expect(await w.pulled()).toEqual(before);
	});

	describe("a vault that does not give back what was uploaded", () => {
		/** Counts the emptyings, the waits, and the times the server was asked whether the uploads are there. */
		const watched = (w: World) => {
			const seen = { empties: 0, waits: 0, asks: 0 };
			const { vault, sleep } = w.baseHost;
			w.baseHost.sleep = async () => {
				seen.waits++;
				await sleep();
			};
			w.baseHost.vault = {
				...vault,
				empty: async () => {
					seen.empties++;
					return vault.empty();
				},
				writes: async (batch) => {
					if (batch.writes.some(({ baseVersion }) => baseVersion > 0))
						seen.asks++;
					return vault.writes(batch);
				},
			};
			return seen;
		};

		it.each([
			["the first of two uploads", 1],
			["the last of two", 2],
		] as const)(
			"because somebody emptied it after %s, and uploaded nothing: that is found out after the first look",
			async (_, at) => {
				const w = await newWorld();
				w.backend.pageSize = 500;
				const rows = many(w, 28);
				const { vault } = w;
				let batches = 0;
				w.baseHost.vault = {
					...vault,
					writes: async (batch) => {
						await vault.writes(batch);
						if (++batches === at) await vault.empty();
						return {};
					},
				};
				const seen = watched(w);
				const error = await failure(w, rows);
				expect(error).toBeInstanceOf(UploadError);
				expect(error).toMatchObject({ code: "conflict" });
				// The sync waits a few times by itself, and it is over with that.
				expect(seen.waits).toBeLessThanOrEqual(4);
				expect(seen.asks).toBe(1);
				// And the next try has it to itself. The question left nothing behind.
				w.baseHost.vault = vault;
				expect((await w.upload(rows)).digest).toBe(digest(rows));
				expect(await w.pulled()).toHaveLength(rows.length + 1);
			},
			TWO_UPLOADS,
		);

		it(
			"because somebody emptied it and is still at it: their rows have the same ids, and there is no head",
			async () => {
				const w = await newWorld();
				w.backend.pageSize = 500;
				const rows = many(w, 28);
				const { vault } = w;
				const batches: Parameters<typeof vault.writes>[0][] = [];
				w.baseHost.vault = {
					...vault,
					writes: async (batch) => {
						await vault.writes(batch);
						if (batches.push(batch) !== 2) return {};
						await vault.empty();
						// Every row, and not the head, which goes last.
						for (const { writes } of batches)
							await vault.writes({
								writes: writes.filter(({ id }) => id !== headId(p, w.keys)),
							});
						return {};
					},
				};
				const seen = watched(w);
				expect(await failure(w, rows)).toMatchObject({ code: "conflict" });
				expect(seen.asks).toBe(1);
			},
			TWO_UPLOADS,
		);

		it("because an open transaction holds the feed back: it waits, accuses nobody and starts nothing over", async () => {
			const w = await newWorld();
			const release = await w.backend.hold();
			const seen = watched(w);
			const { sleep } = w.baseHost;
			w.baseHost.sleep = async () => {
				await sleep();
				if (seen.waits === 7) await release();
			};
			expect((await w.upload()).digest).toBe(digest(w.rows));
			expect(seen.asks).toBeGreaterThan(0);
			expect(seen.empties).toBe(1);
		});

		it.each(["a row", "the head"])(
			"because %s was damaged: it is there, so nobody emptied it",
			async (what) => {
				const w = await newWorld();
				const { vault } = w;
				const id =
					what === "a row"
						? recordId(p, w.keys, "Expense", w.id.lunch)
						: headId(p, w.keys);
				w.baseHost.vault = {
					...vault,
					writes: async (batch) => {
						await vault.writes(batch);
						await w.backend.damage(id);
						return {};
					},
				};
				const seen = watched(w);
				expect(await failure(w)).toMatchObject({ code: "not_read_back" });
				expect(seen.asks).toBeGreaterThan(0);
				expect(seen.empties).toBe(1);
			},
		);

		it.each([
			["no answer", new TypeError("offline")],
			["too much asked at once", { status: 429, code: "rate_limited" }],
			["a conflict that names nothing", { status: 409, code: "conflict" }],
			[
				"a conflict without the write no server takes",
				{ status: 409, code: "conflict", data: { conflictIds: [] } },
			],
		])("and nobody can tell why (%s): that proves nothing", async (_, why) => {
			const w = await newWorld();
			const { vault } = w;
			const hidden = recordId(p, w.keys, "Expense", w.id.lunch);
			w.baseHost.vault = {
				...vault,
				changes: async (q) => {
					const page = await vault.changes(q);
					const records = page.records.filter((r) => r.id !== hidden);
					return { ...page, records };
				},
				writes: async (batch) => {
					if (batch.writes.some(({ baseVersion }) => baseVersion > 0))
						throw Object.assign(new Error("x"), why);
					return vault.writes(batch);
				},
			};
			expect(await failure(w)).toMatchObject({ code: "not_read_back" });
		});

		it("asks with nothing that opens, and with a write that no server can take", async () => {
			const w = await newWorld();
			const { vault } = w;
			const asked: VaultWriteDto[][] = [];
			const release = await w.backend.hold();
			w.baseHost.vault = {
				...vault,
				writes: async (batch) => {
					if (batch.writes.some(({ baseVersion }) => baseVersion > 0)) {
						asked.push(batch.writes);
						await release();
					}
					return vault.writes(batch);
				},
			};
			await w.upload();
			expect(asked).toHaveLength(1);
			for (const write of asked[0] ?? []) {
				const version = write.baseVersion + 1;
				const wire = { ...write, version, deletedAt: null };
				expect(openWire(p, w.keys, wire)).toEqual({ bad: "altered" });
			}
			expect(asked[0]?.at(-1)?.baseVersion).toBe(2 ** 31 - 2);
		});
	});

	describe("two phones that turn protection on at once", () => {
		/** Another phone does all of it once `when` says so, over rows of its own. */
		const meanwhile = (
			w: World,
			when: "it emptied" | "a batch" | "the upload",
			theirs: readonly WireRecord[],
		) => {
			const { vault } = w;
			let isOver = false;
			const other = async () => {
				if (isOver) return;
				isOver = true;
				await uploadAll({ ...w.baseHost, vault }, theirs);
			};
			let batches = 0;
			w.baseHost.vault = {
				...vault,
				empty: async () => {
					await vault.empty();
					if (when === "it emptied") await other();
				},
				writes: async (batch) => {
					if (when === "a batch" && ++batches === 2) await other();
					await vault.writes(batch);
				},
				changes: async (q) => {
					if (when === "the upload") await other();
					return vault.changes(q);
				},
			};
		};

		it.each([
			["it emptied", 0],
			["a batch", 28],
			["the upload", 0],
		] as const)(
			"the one that was overtaken after %s finds out, also when both have the same rows, and takes nobody's vault for its own",
			async (when, large) => {
				const w = await newWorld();
				w.backend.pageSize = 500;
				const rows = many(w, large);
				const period = newPeriod(p);
				meanwhile(w, when, rows);
				const error = await w.upload(rows, period).then(
					() => null,
					(e: unknown) => e,
				);
				expect(error).toBeInstanceOf(UploadError);
				expect(error).toMatchObject({ code: "conflict" });
				// The other one's is whole, and the next try has it all to itself.
				const a = await w.fresh();
				expect((await a.store.period.known())?.secret).not.toBe(period);
				expect(await a.issues()).toEqual([]);
				const up = await w.upload(rows, period);
				expect(up.digest).toBe(digest(rows));
				// What it read back is all this vault holds: no third phone reads it again.
				expect((await up.store.period.known())?.secret).toBe(period);
			},
			TWO_UPLOADS,
		);
	});

	/** The app shows "offline" for a connection that failed and "failed" for these, so the kind of error is the answer. */
	const failure = (w: World, rows?: readonly WireRecord[]) =>
		w.upload(rows).then(
			() => null,
			(error: unknown) => error,
		);

	it("an upload that does not read back as it was sent fails with not_read_back", async () => {
		const w = await newWorld();
		const { changes } = w.vault;
		const hidden = recordId(p, w.keys, "Expense", w.id.lunch);
		w.baseHost.vault = {
			...w.vault,
			changes: async (q) => {
				const page = await changes(q);
				return {
					...page,
					records: page.records.filter((r) => r.id !== hidden),
				};
			},
		};
		const error = await failure(w);
		expect(error).toBeInstanceOf(UploadError);
		expect(error).toMatchObject({ code: "not_read_back" });
	});

	it("an upload that gets no answer when it reads back is a connection that failed, not a failed upload", async () => {
		const w = await newWorld();
		const { changes, writes } = w.vault;
		let isUp = false;
		w.baseHost.vault = {
			...w.vault,
			writes: async (batch) => {
				const answer = await writes(batch);
				isUp = true;
				return answer;
			},
			changes: async (q) => {
				if (isUp) throw new Error("offline");
				return changes(q);
			},
		};
		const error = await failure(w);
		expect(error).toBeInstanceOf(VaultFailure);
		expect(error).not.toBeInstanceOf(UploadError);
	});

	it("an upload whose keys went away fails with locked, before it starts and in the middle", async () => {
		for (const calls of [0, 3]) {
			const w = await newWorld();
			const { keys } = w.baseHost;
			let left = calls;
			w.baseHost.keys = () => (left-- > 0 ? keys() : null) as never;
			const error = await failure(w);
			expect(error, String(calls)).toBeInstanceOf(UploadError);
			expect(error, String(calls)).toMatchObject({ code: "locked" });
		}
	});

	it("a row no upload can hold fails with row_too_large", async () => {
		const w = await newWorld();
		const rows = w.rows.map((r) =>
			r.table === "Expense"
				? {
						...r,
						row: { ...r.row, description: "x".repeat(VAULT_MAX_BATCH_BYTES) },
					}
				: r,
		);
		const error = await failure(w, rows);
		expect(error).toBeInstanceOf(UploadError);
		expect(error).toMatchObject({ code: "row_too_large" });
	});

	it("a vault has one period from its first fill on, and the next vault another one", async () => {
		const w = await newWorld();
		const period = newPeriod(p);
		expect(Buffer.from(period, "base64url")).toHaveLength(32);
		await w.upload(w.rows, period);
		const a = await w.fresh();
		const first = await a.store.period.known();
		expect(first?.secret).toBe(period);
		ok(await a.do("categories.update", { id: w.id.red, name: "Rojo" }));
		await a.sync();
		expect(await (await w.fresh()).store.period.known()).toEqual({
			secret: first?.secret,
			head: 2,
		});
		await w.restore([]);
		await w.upload();
		const next = await (await w.fresh()).store.period.known();
		expect(next?.head).toBe(1);
		expect(next?.secret).not.toBe(first?.secret);
	});
}
