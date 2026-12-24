// Turning protection on: seals every row, uploads them, and reads the vault
// back into a fresh store for the caller to compare with the server's answers.
// There is no progress to keep: each run pulls what the vault has and sends
// what differs, so one that was interrupted, or whose answer was lost, goes on
// where it stopped. The head goes last.
import {
	recordKey,
	toWireRow,
	type WireRecord,
} from "@retrospend/api-contract/protection-rows";
import { rowPrint, rowsDigest } from "@retrospend/crypto";
import { createChecksum } from "./checksum";
import { type Held, openHeld, sameContent } from "./held";
import { memoryStore } from "./memory";
import { fromVault, MAX_TRIES, persist, waitAfter } from "./network";
import { EMPTY_PLAN, fits, type Plan, planned } from "./plan";
import { pullPages } from "./pull";
import {
	headId,
	openWire,
	type Payload,
	placeOf,
	recordId,
	rowIdOf,
	sealWrite,
} from "./records";
import { openProtectedStore } from "./store";
import type { Host, Keys, ProtectedStore } from "./types";

export interface Uploaded {
	/** Reads only what the vault gave back. */
	store: ProtectedStore;
	/** `rowsDigest` of the rows read back, equal to that of the rows given. */
	digest: string;
	rows: number;
	headVersion: number;
}

/** `rows`: every sealed-class row of the account, from the export route. */
export async function uploadAll(
	host: Omit<Host, "actions" | "cache">,
	rows: readonly WireRecord[],
): Promise<Uploaded> {
	const p = host.crypto;
	// Asked for at each use, as in the store: a session end zeroes them.
	const keys = (): Keys => {
		const now = host.keys();
		if (!now) throw new Error("The keys are locked");
		return now;
	};
	const head = headId(p, keys());
	const wanted = new Map<string, Payload>();
	const given: string[] = [];
	for (const { table, row } of rows) {
		const wire = toWireRow(table, row);
		wanted.set(recordId(p, keys(), table, rowIdOf(table, wire)), {
			table,
			row: wire,
		});
		given.push(rowPrint(p, recordKey({ table, row: wire }), wire));
	}
	const expected = rowsDigest(p, given);

	let have: Map<string, Held> | null = null;
	await persist(host, async () => {
		have ??= await vaultNow(host, keys);
		const records = have;
		// After a failed upload, what the vault has is read again.
		have = null;
		const last = records.get(head);
		// Every record but the head, which speaks of older rows until the end.
		const rowsHeld = new Map(records);
		rowsHeld.delete(head);
		const headPayload = (writes: Plan["writes"]): Payload => ({
			...last?.p,
			phones: {},
			sum: createChecksum(p, rowsHeld, keys).after(
				[...writes.keys()].map((id) => ({
					id,
					baseVersion: records.get(id)?.s ?? 0,
				})),
			),
		});
		const room = planned(headPayload(new Map())).bytes;
		const next = new Map(wanted);
		for (const [id, held] of records) {
			const place = held.p && placeOf(held.p);
			if (place && !wanted.has(id))
				next.set(id, { table: place.table, id: place.rowId, deleted: true });
		}
		let plan: Plan = EMPTY_PLAN;
		let full = false;
		for (const [id, payload] of next) {
			const has = records.get(id);
			if (has?.p && !has.bad && sameContent(has.p, payload)) continue;
			const writes = new Map(plan.writes).set(id, planned(payload));
			full = !fits({ ...plan, writes }, room);
			if (full) break;
			plan = { ...plan, writes };
		}
		if (plan.writes.size === 0) {
			if (full) throw new Error("A row is too large to seal");
			if (last?.p && createChecksum(p, records, keys).fits()) return false;
		}
		const writes = new Map(plan.writes);
		if (!full) writes.set(head, planned(headPayload(plan.writes)));
		const sealed = [...writes].map(([id, { payload }]) =>
			sealWrite(p, keys(), id, records.get(id)?.s ?? 0, payload),
		);
		await fromVault(() => host.vault.writes({ writes: sealed }));
		for (const { id, baseVersion } of sealed) {
			const version = baseVersion + 1;
			const payload = writes.get(id)?.payload as Payload;
			records.set(id, { v: version, s: version, p: payload });
		}
		have = records;
		return true;
	});

	// The feed holds a write back while an older transaction is open anywhere.
	for (let tries = 1; ; tries++) {
		const cache = memoryStore();
		const store = await openProtectedStore({
			...host,
			actions: memoryStore(),
			cache,
		});
		const { status, issues } = await store.sync();
		const { records } = await openHeld(cache);
		const found = [...records.values()].flatMap(({ p: payload }) =>
			payload?.row ? [payload as unknown as WireRecord] : [],
		);
		const digest = rowsDigest(
			p,
			found.map((r) => rowPrint(p, recordKey(r), r.row)),
		);
		const headVersion = records.get(head)?.v ?? 0;
		if (status === "ok" && issues === 0 && digest === expected && headVersion)
			return { store, digest, rows: found.length, headVersion };
		if (tries === MAX_TRIES)
			throw new Error("The vault did not give back what was uploaded");
		await host.sleep(waitAfter(tries));
	}
}

/** Everything the vault holds now, opened. */
async function vaultNow(
	host: Omit<Host, "actions" | "cache">,
	keys: () => Keys,
): Promise<Map<string, Held>> {
	const held = await openHeld(memoryStore());
	const { wires, cursor, ids } = await pullPages(host, undefined);
	await held.takeIn(
		wires,
		(wire) => openWire(host.crypto, keys(), wire),
		{ cursor, complete: true },
		ids,
		{
			id: headId(host.crypto, keys()),
			mark: 0,
			uploadIn: () => undefined,
			print: () => "",
		},
	);
	return new Map(held.records);
}
