/**
 * The write compare of a budget movement (write-parity-movement.ts). A SET's
 * delta is the server's call at send: the device computed it for the preview,
 * the server computes it again, so only the envelope it names, its month, kind
 * and batch are held. Every other kind is held on every column.
 */
import { describe, expect, it } from "vitest";
import type { MovementChange } from "./device/pending";
import { MemoryStore } from "./memory-store";
import { movementRow, movementWorld } from "./movement-test-world";
import { compareChange, compareEntry } from "./write-parity";

const ACKED = { bookedAt: 0, version: null };
const change = (row: ReturnType<typeof movementRow>): MovementChange => ({
	table: "budgetMovements",
	id: row.id,
	before: null,
	after: row,
});
const live = (row?: ReturnType<typeof movementRow>) =>
	new MemoryStore({
		rows: movementWorld({ movements: row ? [row] : [] }),
	}).snapshot();

const assign = movementRow("m1", {
	toEnvelopeId: "dining",
	amount: "1000",
	kind: "ASSIGN",
});
const set = movementRow("m2", {
	fromEnvelopeId: "dining",
	toEnvelopeId: null,
	amount: "500",
	kind: "SET",
});

describe("comparing an acked movement with the row a pull brought", () => {
	it("matches by value (1000 and 1000.00)", () => {
		expect(
			compareChange(
				live({ ...assign, amount: "1000.00" }),
				change(assign),
				ACKED,
			),
		).toEqual({ id: "m1", outcome: "match" });
	});

	it("names the columns that differ for any kind but SET", () => {
		expect(
			compareChange(live({ ...assign, amount: "1001" }), change(assign), ACKED),
		).toEqual({ id: "m1", outcome: "differs", fields: ["amount"] });
		expect(
			compareChange(
				live({ ...assign, toEnvelopeId: "rent", kind: "MOVE" }),
				change(assign),
				ACKED,
			),
		).toEqual({
			id: "m1",
			outcome: "differs",
			fields: ["toEnvelopeId", "kind"],
		});
	});

	it("leaves a SET's delta to the server: another amount or direction still matches", () => {
		expect(
			compareChange(
				live({
					...set,
					amount: "20",
					fromEnvelopeId: null,
					toEnvelopeId: "dining",
				}),
				change(set),
				ACKED,
			),
		).toEqual({ id: "m2", outcome: "match" });
	});

	it("still holds a SET to its envelope, month, kind and batch", () => {
		expect(
			compareChange(
				live({ ...set, fromEnvelopeId: "rent" }),
				change(set),
				ACKED,
			),
		).toEqual({ id: "m2", outcome: "differs", fields: ["envelopeId"] });
		expect(
			compareChange(live({ ...set, month: 202612 }), change(set), ACKED),
		).toEqual({ id: "m2", outcome: "differs", fields: ["month"] });
		expect(
			compareChange(live({ ...set, kind: "ASSIGN" }), change(set), ACKED),
		).toMatchObject({
			outcome: "differs",
			fields: expect.arrayContaining(["kind"]),
		});
	});

	it("skips a row the pull does not have (the server wrote none for a zero delta)", () => {
		expect(compareChange(live(), change(set), ACKED)).toEqual({
			id: "m2",
			outcome: "skipped",
			code: "gone_already",
		});
		expect(compareEntry(live(assign), [change(assign)], ACKED)).toEqual([
			{ id: "m1", outcome: "match" },
		]);
	});
});
