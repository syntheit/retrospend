/** Turning on: every row sealed and uploaded, resumed after a failure, and read back. */
import {
	recordKey,
	toWireRow,
	type WireRecord,
	type WireRow,
} from "@retrospend/api-contract/protection-rows";
import { rowPrint, rowsDigest } from "@retrospend/crypto";
import { expect, it } from "vitest";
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
		await expect(w.upload(rows)).rejects.toThrow();
		await expect(w.upload(rows)).rejects.toThrow();
		const up = await w.upload(rows);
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
		await w.upload(rows);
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

	it("an upload that does not read back as it was sent fails", async () => {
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
		await expect(w.upload()).rejects.toThrow("did not give back");
	});
}
