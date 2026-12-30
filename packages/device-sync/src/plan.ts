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
import { type Held, sameContent } from "./held";
import { isKeep, isUndoKeep } from "./keep";
import {
	aboutIn,
	isGivenUp,
	type Payload,
	rowIdOf,
	WIDEST,
	withWords,
} from "./records";
import type { FullRow, Refusal, RowChange } from "./types";

/** Where undo-stash.ts keeps the rows a delete took. They stay on this phone. */
export const UNDO_TABLE = "IdempotencyKey";

export interface Plan {
	writes: ReadonlyMap<string, { payload: Payload; bytes: number }>;
	undo: ReadonlyMap<string, FullRow["row"] | null>;
}
export const EMPTY_PLAN: Plan = { writes: new Map(), undo: new Map() };

/** A record with the bytes it takes up at most, whatever it will say of itself (records.ts, `Words`). */
export const planned = (payload: Payload) => ({
	payload,
	bytes: sealedSize(withWords(payload, WIDEST)),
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

/** What an action is to the balances: the person typed one, or took that back; or it puts back rows from before, a typed one's leg among them. */
type Word = "typed" | "untyped" | "kept";
const TYPES_BALANCE = "accounts.updateBalance";

/** `undone`: the route of the action it takes back. */
export function wordOf(
	route: readonly string[],
	undone: readonly string[] | undefined,
): Word | undefined {
	if (isKeep(route) || isUndoKeep(route)) return "kept";
	if (route.join(".") === TYPES_BALANCE) return "typed";
	return undone?.join(".") === TYPES_BALANCE ? "untyped" : undefined;
}

/**
 * What an action says of the balances somebody has to check: only a figure the
 * person typed settles one. Every edit of an account records the day's balance
 * anew, so that says nothing.
 */
function wordOnBalances(
	changes: readonly RowChange[],
	word: Word | undefined,
	isOverGivenUp: (legId: string) => boolean,
) {
	/** The accounts whose balance was typed, with the leg that booked it, if any. */
	const typed = new Map<unknown, unknown>();
	/** Typed balances that were taken back, by their legs. */
	const gone = new Set<unknown>();
	/** Accounts a leg moves that moved them before it was given up. */
	const twice = new Set<unknown>();
	for (const { table, before, after } of changes) {
		const row = after ?? before;
		if (table === "AccountLeg" && after && isOverGivenUp(String(after.id)))
			twice.add(after.accountId);
		if (table === "AssetSnapshot" && word === "typed")
			typed.set(row?.accountId, typed.get(row?.accountId) ?? true);
		if (table !== "AccountLeg" || row?.source !== "BALANCE_UPDATE") continue;
		if (!after) gone.add(row.id);
		else if (!before && word !== "kept") typed.set(row.accountId, row.id);
	}
	return { typed, gone, twice, isUntyped: word === "untyped" };
}

const withoutQuestion = (p: Payload | null | undefined): Payload => {
	if (!p || p.deleted) return {};
	const { check: _check, checked: _checked, ...rest } = p;
	return rest;
};

/** An account's open question (`check`), or what settled the last one (`checked`), after an action. */
function questionAfter(
	state: Payload | null | undefined,
	account: string,
	{ typed, gone, twice, isUntyped }: ReturnType<typeof wordOnBalances>,
	asks: readonly string[],
): Payload {
	const { check, checked } = state ?? {};
	// Written anew by a Keep, with the question it had when it was lost.
	if (!state?.row && asks.includes(account)) return { check: true };
	const isTakenBack = checked !== undefined && (isUntyped || gone.has(checked));
	// One that was given up comes back from an older copy: its legs went on.
	if (isTakenBack || twice.has(account) || isGivenUp(state))
		return { check: true };
	if (check === true)
		return typed.has(account)
			? { checked: typed.get(account) as Payload[string] }
			: { check };
	return checked === undefined ? {} : { checked };
}

/** The plan with a question on this account, in the same upload as what it is asked for. */
export function asking(plan: Plan, id: string, now: Held | undefined): Plan {
	const p = plan.writes.get(id)?.payload ?? now?.p;
	if (!p?.row || p.check === true) return plan;
	const writes = new Map(plan.writes).set(id, planned({ ...p, check: true }));
	return { ...plan, writes };
}

/** The accounts a change moves by their legs. */
const movedBy = ({ table, before, after }: RowChange): unknown[] =>
	table === "AccountLeg"
		? [before?.accountId, after?.accountId].filter(Boolean)
		: [];

/**
 * The plan with an action's changes added, or why they cannot be sent: a row
 * that is not the vault's to hold, a record whose newest version this phone
 * could not read, which a write would destroy, one whose copy still waits to go
 * back, or a leg of an account this
 * phone has no copy of, whose balance would not move with it.
 */
export function withChanges(
	plan: Plan,
	changes: readonly RowChange[],
	idOf: (table: string, rowId: string) => string,
	held: ReadonlyMap<string, Held>,
	/** Whether a change may go on top of this record now (held.ts, due.ts). */
	isWritable: (record: Held | undefined) => boolean,
	timesOf: (recordId: string) => Times,
	word?: Word,
	/** The accounts whose balance was in question when a choice was made of them. */
	asks: readonly string[] = [],
): Plan | Refusal {
	const writes = new Map(plan.writes);
	const undo = new Map(plan.undo);
	const isOverGivenUp = (rowId: string) =>
		isGivenUp(held.get(idOf("AccountLeg", rowId))?.p);
	const said = wordOnBalances(changes, word, isOverGivenUp);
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
		const isLost = movedBy(change).some(
			(account) => held.get(idOf("AssetAccount", String(account)))?.p === null,
		);
		if (isLost || !isWritable(now))
			return { code: "record_unreadable", status: 409 };
		// An earlier action of the same upload may have said something already.
		const state = writes.get(id)?.payload ?? now?.p;
		const known: Payload = {
			...withoutQuestion(now?.p),
			...(table === "AssetAccount" && questionAfter(state, rowId, said, asks)),
		};
		const mended = now?.p?.mended;
		const mark: Payload = {
			...(mended === undefined ? {} : { mended }),
			...aboutIn(state),
		};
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
			: {
					table,
					id: rowId,
					deleted: true,
					times: timesOf(id),
					...mark,
					// Whose balance it moved: that account is asked about when this goes
					// back over one nobody could read (mend.ts).
					...(table === "AccountLeg" && {
						accountId: (before?.accountId ?? null) as Payload[string],
					}),
				};
		// A row that is as it was is not sent for its times.
		const same = now?.p
			? sameContent({ ...now.p, times: null }, { ...payload, times: null })
			: !kept;
		if (same) writes.delete(id);
		else writes.set(id, planned(payload));
	}
	return { writes, undo };
}
