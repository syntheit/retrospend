// What an upload holds: the rows a run of actions changed, as sealed records.
// Later actions in one upload replace the row an earlier one wrote, so a batch
// carries each record once, and a row that ends as it was is not sent.

import {
	isRecordModel,
	recordSpec,
	SEALED_COLUMNS,
	SEALED_TABLES,
	type SealedTable,
} from "@retrospend/api-contract/protection-inventory";
import { DROPPED_TABLES } from "@retrospend/api-contract/protection-inventory-plain";
import {
	toWireRow,
	type WireRow,
} from "@retrospend/api-contract/protection-rows";
import { sharedLinkOf } from "@retrospend/api-contract/protection-shared-links";
import {
	VAULT_MAX_BATCH_BYTES,
	VAULT_MAX_WRITES,
} from "@retrospend/api-contract/vault";
import { sealedSize } from "@retrospend/crypto";
import type { Times } from "./edits";
import { type Held, sameContent, writable } from "./held";
import { type Payload, rowIdOf } from "./records";
import type { FullRow, Refusal, RowChange } from "./types";

/** Where undo-stash.ts keeps the rows a delete took. They stay on this phone. */
export const UNDO_TABLE = "IdempotencyKey";

export interface Plan {
	writes: ReadonlyMap<string, { payload: Payload; bytes: number }>;
	undo: ReadonlyMap<string, FullRow["row"] | null>;
}
export const EMPTY_PLAN: Plan = { writes: new Map(), undo: new Map() };

export const planned = (payload: Payload) => ({
	payload,
	bytes: sealedSize(payload),
});

/** Whether the plan and the head record fit in one upload. */
export function fits(plan: Plan, headBytes: number): boolean {
	let bytes = headBytes;
	for (const w of plan.writes.values()) bytes += w.bytes;
	return (
		plan.writes.size + 1 <= VAULT_MAX_WRITES && bytes <= VAULT_MAX_BATCH_BYTES
	);
}

/** Whether protection keeps this change on the server instead: a personal action must not make one. */
function staysPlain({ table, before, after }: RowChange): boolean {
	if (!isRecordModel(table)) return true;
	if (Object.hasOwn(SEALED_COLUMNS, table)) {
		if (!before || !after) return true;
		const { columns } = recordSpec(table);
		return Object.keys(after).some(
			(c) =>
				!Object.hasOwn(columns, c) &&
				c !== "updatedAt" &&
				JSON.stringify(after[c]) !== JSON.stringify(before[c]),
		);
	}
	const { plainRows }: SealedTable =
		SEALED_TABLES[table as keyof typeof SEALED_TABLES];
	return (
		plainRows !== undefined &&
		(after ?? before)?.[plainRows.column] === plainRows.value
	);
}

/**
 * The plan with an action's changes added, or why they cannot be sent: a row
 * that is not the vault's to hold, or a record whose newest version this phone
 * could not read, which a write would destroy.
 */
export function withChanges(
	plan: Plan,
	changes: readonly RowChange[],
	idOf: (table: string, rowId: string) => string,
	held: ReadonlyMap<string, Held>,
	timesOf: (recordId: string) => Times,
): Plan | Refusal {
	const writes = new Map(plan.writes);
	const undo = new Map(plan.undo);
	// Whose balance was typed: only that records one anew. It needs no check then.
	const typed = new Set(
		changes.flatMap(({ table, before, after }) =>
			table === "AssetSnapshot" &&
			after &&
			after.recordedAt !== before?.recordedAt
				? [after.accountId]
				: [],
		),
	);
	for (const change of changes) {
		const { table, before, after } = change;
		if (table === UNDO_TABLE) {
			undo.set(change.id, after);
			continue;
		}
		if (Object.hasOwn(DROPPED_TABLES, table)) continue;
		if (staysPlain(change) || !isRecordModel(table))
			return { code: "not_sealed", status: 500, data: { table } };
		const rowId = rowIdOf(table, (after ?? before) as WireRow);
		const id = idOf(table, rowId);
		const now = held.get(id);
		if (!writable(now)) return { code: "record_unreadable", status: 409 };
		const { check, ...rest } = (
			now?.p && !now.p.deleted ? now.p : {}
		) as Payload;
		// An earlier action of the same upload may have settled it.
		const earlier = writes.get(id)?.payload;
		const isSettled = typed.has(rowId) || (!!earlier && !earlier.check);
		const known: Payload =
			check !== undefined && !isSettled ? { ...rest, check } : rest;
		const mended = now?.p?.mended;
		const mark: Payload = mended === undefined ? {} : { mended };
		// The person's own columns of a shared row: a record only while they say something.
		const kept =
			after &&
			(!Object.hasOwn(SEALED_COLUMNS, table) || sharedLinkOf(table, after));
		const payload: Payload = kept
			? {
					...known,
					...mark,
					table,
					times: timesOf(id),
					row: { ...(known.row as WireRow), ...toWireRow(table, after) },
				}
			: { table, id: rowId, deleted: true, times: timesOf(id), ...mark };
		// A row that is as it was is not sent for its times.
		const same = now?.p
			? sameContent({ ...now.p, times: null }, { ...payload, times: null })
			: !kept;
		if (same) writes.delete(id);
		else writes.set(id, planned(payload));
	}
	return { writes, undo };
}
