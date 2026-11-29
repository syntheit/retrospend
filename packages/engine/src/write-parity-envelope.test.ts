/**
 * An acked envelope entry held to the row a pull brought, by the columns the
 * conformance suite holds equal. Rent is Monthly 500.00 at version 4, edited on
 * the device to a bill of 12,000.00 (version 5); the answer names 5 and the pull
 * brings the server's row. The server decides the start month of a target and
 * the sort order of a regroup at send, so those are not held.
 */
import { describe, expect, it } from "vitest";
import type { EnvelopeChange } from "./envelope-rows";
import { envelopeWithoutText } from "./envelope-rows";
import { fixtureRow } from "./fixtures";
import { MemoryStore } from "./memory-store";
import { compareEntry } from "./write-parity";

const before = {
	...fixtureRow("envelopes", "e1"),
	version: 4,
	targetStartMonth: 202611,
};
const after = {
	...before,
	kind: "BILL",
	targetAmount: "12000",
	targetDueDate: new Date("2026-12-20T00:00:00Z"),
	targetRepeat: "MONTHLY",
	version: 5,
};
const change: EnvelopeChange = {
	table: "envelopes",
	id: "e1",
	before: envelopeWithoutText(before),
	after: envelopeWithoutText(after),
};
const ACK = { bookedAt: 0, version: "5" };
const pulled = (row: Record<string, unknown>) =>
	new MemoryStore({
		rows: { envelopes: [{ ...after, ...row }] as never },
	}).snapshot();

describe("compareEntry of an envelope entry", () => {
	it("matches the row the pull brought, by value, holding no name", () => {
		expect(
			compareEntry(
				pulled({ targetAmount: "12000.00", name: "Renamed" }),
				[change],
				ACK,
			),
		).toEqual([{ id: "e1", outcome: "match" }]);
	});

	it("names the columns that differ", () => {
		expect(
			compareEntry(
				pulled({ targetAmount: "12001", kind: "SAVINGS" }),
				[change],
				ACK,
			),
		).toEqual([
			{ id: "e1", outcome: "differs", fields: ["kind", "targetAmount"] },
		]);
	});

	it("leaves out what the server decides at send: the start month of a target and a regroup's order", () => {
		expect(
			compareEntry(
				pulled({ targetStartMonth: 202612, sortOrder: 9 }),
				[change],
				ACK,
			),
		).toEqual([{ id: "e1", outcome: "match" }]);
	});

	it("skips a row at another version than the ack named, and a row the pull no longer has", () => {
		expect(
			compareEntry(pulled({ version: 6, kind: "SAVINGS" }), [change], ACK),
		).toEqual([{ id: "e1", outcome: "skipped", code: "changed_since" }]);
		expect(
			compareEntry(new MemoryStore({ rows: {} }).snapshot(), [change], ACK),
		).toEqual([{ id: "e1", outcome: "skipped", code: "gone_already" }]);
		// An ack that names no version never equals the pulled one.
		expect(
			compareEntry(pulled({}), [change], { bookedAt: 0, version: null }),
		).toEqual([{ id: "e1", outcome: "skipped", code: "changed_since" }]);
	});
});
