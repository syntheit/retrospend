/** Turning on: every row sealed and uploaded, resumed after a failure, and read back. */
import {
	recordKey,
	toWireRow,
	type WireRecord,
	type WireRow,
} from "@retrospend/api-contract/protection-rows";
import { VAULT_MAX_BATCH_BYTES } from "@retrospend/api-contract/vault";
import { rowPrint, rowsDigest } from "@retrospend/crypto";
import { expect, it } from "vitest";
import { newPeriod, UploadError } from "../../src";
import { VaultFailure } from "../../src/network";
import { recordId } from "../../src/records";
import { type NewWorld, ok, p, type World } from "../world";

const digest = (rows: readonly WireRecord[]) =>
	rowsDigest(
		p,
		rows.map((r) => rowPrint(p, recordKey(r), toWireRow(r.table, r.row))),
	);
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
	it("uploads every row in batches, goes on after a failure at any batch, and reads all of it back", async () => {
		const w = await newWorld();
		w.backend.pageSize = 500;
		const rows = many(w, 28);
		const { writes } = w.vault;
		const sent: number[] = [];
		let calls = 0;
		w.baseHost.vault = {
			...w.vault,
			writes: async (batch) => {
				calls++;
				// The second never leaves; sent again, it arrives and its answer is lost.
				if (calls === 2) throw new Error("offline");
				sent.push(batch.writes.length);
				await writes(batch);
				if (calls === 3) throw new Error("the connection dropped");
				return {};
			},
		};
		// The host keeps the period of its run, so the head too is written once.
		const period = newPeriod(p);
		await expect(w.upload(rows, period)).rejects.toThrow();
		await expect(w.upload(rows, period)).rejects.toThrow();
		const up = await w.upload(rows, period);
		// Each row once, and the head at the end.
		expect(sent).toHaveLength(2);
		expect(sent.reduce((n, size) => n + size)).toBe(rows.length + 1);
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
		// Nothing is left to send.
		await w.upload(rows, period);
		expect(sent).toHaveLength(2);
	}, 60_000);

	it("an upload run again sends only what changed since, and takes back a row that is gone", async () => {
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
			head: { version: 2 },
		});
		expect(up.rows).toHaveLength(rows.length);
		const [a] = [await w.fresh()];
		expect(Object.keys(await a.rows())).toHaveLength(rows.length);
		ok(
			await a.store.read({
				route: ["expenses", "get"],
				input: { id: w.id.lunch },
			}),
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
		await w.upload(w.rows.slice(1), period);
		ok(await a.do("categories.update", { id: w.id.red, name: "Rojo" }));
		await a.sync();
		expect(await (await w.fresh()).store.period.known()).toEqual({
			secret: first?.secret,
			head: 3,
		});
		await w.restore([]);
		await w.upload();
		const next = await (await w.fresh()).store.period.known();
		expect(next?.head).toBe(1);
		expect(next?.secret).not.toBe(first?.secret);
	});
}
