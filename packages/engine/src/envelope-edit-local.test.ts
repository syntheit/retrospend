/**
 * The device's set-target, rename and regroup over the movement world
 * (movement-test-world.ts: ARS, clock 2026-11-14T15:00Z, month 202611, Rent
 * (sort order 0), Dining (1) and Spending (2, Everything else) in one group,
 * every row at version 0, Rent and Dining Monthly with no amount), with
 * hand-derived values. The same steps run against the server in
 * src/server/services/__tests__/envelope-edit-conformance.pg.test.ts; here the
 * cases that need a store of their own: the row as stored, the preview, undo,
 * and the figures a target leaves where they were.
 *
 *   Rent to a bill of 12,000.00 due Dec 20, repeating monthly:
 *     kind BILL, targetAmount "12000", dueDate 2026-12-20, repeat MONTHLY,
 *     start month 202611, version 0 to 1; the leftover rule stays CARRY
 *   Dining to Monthly again from NONE: the rule takes the style's default
 *   a regroup takes the next sort order after every envelope of the book: 3
 */
import { FIGURE_NOT_PLANNED_YET } from "@retrospend/domain/envelope/verdict";
import { describe, expect, it } from "vitest";
import { type EnvelopeOp, envelopePlanOf } from "./device/envelope-book";
import { ENVELOPE_SET_TARGET_MUTATION } from "./envelope-mutations";
import { ConflictError } from "./errors";
import { LocalDb } from "./local-db";
import { MemoryStore } from "./memory-store";
import { movementWorld, NOW, USER } from "./movement-test-world";
import { createDevicePreviewRunner } from "./preview";
import { deviceFigures } from "./registry";

const ID = (n: number) =>
	`00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const ars = (minor: number) => ({ minor, currency: "ARS" });
const WHO = { userId: USER, now: NOW };

const world = () => new MemoryStore({ rows: movementWorld() });

const bill = (n: number, envelopeId = "rent"): EnvelopeOp => ({
	kind: "setTarget",
	body: {
		id: ID(n),
		envelopeId,
		kind: "BILL",
		target: {
			kind: "BILL",
			amount: "12000.00",
			dueDate: "2026-12-20",
			repeat: "MONTHLY",
		},
	},
});
const rename = (n: number, name: string, envelopeId = "rent"): EnvelopeOp => ({
	kind: "updateEnvelope",
	body: { id: ID(n), envelopeId, name },
});

const write = (store: MemoryStore, op: EnvelopeOp) => {
	const plan = envelopePlanOf(op, WHO);
	return new LocalDb(store).write(plan.id, plan.write);
};
const rent = (store: MemoryStore) => store.get("envelopes", "rent");

describe("the rows a write stores", () => {
	it("a bill replaces the whole target, moves the version once and keeps the leftover rule", async () => {
		const store = world();
		await write(store, bill(1));
		expect(rent(store)).toMatchObject({
			kind: "BILL",
			targetAmount: "12000",
			targetDueDate: new Date("2026-12-20T00:00:00Z"),
			targetRepeat: "MONTHLY",
			targetMode: "REFILL",
			targetCadence: "MONTH",
			targetMonthlyAmount: null,
			targetCurrency: null,
			targetStartMonth: 202611,
			targetTemplateId: null,
			targetLiabilityId: null,
			leftoverRule: "CARRY",
			version: 1,
			name: "Rent",
		});
	});

	it("entering Monthly from No target takes the style's leftover default and drops the sweep, in one version step", async () => {
		const store = world();
		await store.transaction((tx) => {
			const dining = tx.get("envelopes", "dining");
			if (dining)
				tx.put("envelopes", {
					...dining,
					kind: "NONE",
					leftoverRule: "SWEEP",
					leftoverSweepToId: "rent",
					version: 3,
				});
		});
		await write(store, {
			kind: "setTarget",
			body: {
				id: ID(2),
				envelopeId: "dining",
				kind: "MONTHLY",
				target: {
					kind: "MONTHLY",
					amount: "200.00",
					mode: "REFILL",
					cadence: "MONTH",
				},
			},
		});
		expect(store.get("envelopes", "dining")).toMatchObject({
			kind: "MONTHLY",
			targetAmount: "200",
			leftoverRule: "CARRY",
			leftoverSweepToId: null,
			version: 4,
		});
	});

	it("a rename stores the name and a regroup the group and the next order, one step for both", async () => {
		const store = world();
		await store.transaction((tx) => {
			const group = tx.list("envelopeGroups")[0];
			if (group)
				tx.put("envelopeGroups", { ...group, id: "other", sortOrder: 1 });
		});
		await write(store, {
			kind: "updateEnvelope",
			body: { id: ID(3), envelopeId: "rent", name: "Rent 2", groupId: "other" },
		});
		expect(rent(store)).toMatchObject({
			name: "Rent 2",
			groupId: "other",
			sortOrder: 3,
			version: 1,
		});
		// The next edit counts from there.
		await write(store, rename(4, "Rent 3"));
		expect(rent(store)).toMatchObject({ name: "Rent 3", version: 2 });
	});
});

describe("the preview runner and undo", () => {
	it("shows what a target changes and what it leaves, writes nothing, and applies exactly that", async () => {
		const store = world();
		const runner = createDevicePreviewRunner({
			store,
			figures: deviceFigures({ clock: () => NOW }),
			actor: { userId: USER },
		});
		const input = {
			...(bill(1).body as never as Record<string, unknown>),
			...WHO,
		};
		const preview = await runner.preview(
			ENVELOPE_SET_TARGET_MUTATION,
			input as never,
		);
		expect(rent(store)).toMatchObject({ kind: "MONTHLY", version: 0 });
		// A target moves no money: no figure changes, and the sheet lists what stays where it was.
		expect(preview.changes).toEqual([]);
		const stays = preview.unchanged.find(
			(c) => c.id === FIGURE_NOT_PLANNED_YET,
		);
		expect(stays?.value).toEqual([ars(100_000_000)]);
		const { undo, ...applied } = await runner.apply(
			ENVELOPE_SET_TARGET_MUTATION,
			input as never,
		);
		expect(applied.changes).toEqual(preview.changes);
		expect(undo.kind).toBe("revert");
		expect(rent(store)).toMatchObject({ kind: "BILL", version: 1 });
	});

	it("undo before send puts the row back exactly, and refuses once the row changed since", async () => {
		const store = world();
		const before = rent(store);
		const first = await write(store, bill(1));
		const second = await write(store, rename(2, "Rent 2"));
		// The newer edit moved the row: the first one's undo is stale and writes nothing.
		await expect(new LocalDb(store).undo(first.undo)).rejects.toBeInstanceOf(
			ConflictError,
		);
		expect(rent(store)).toMatchObject({ name: "Rent 2", kind: "BILL" });
		await new LocalDb(store).undo(second.undo);
		await new LocalDb(store).undo(first.undo);
		expect(rent(store)).toEqual(before);
	});
});
