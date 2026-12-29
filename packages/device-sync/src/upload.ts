// Turning protection on: seals every row, uploads them, and reads the vault
// back into a fresh store for the caller to compare with the server's answers.
// There is no progress to keep: each run pulls what the vault has and sends
// what differs, so one that was interrupted, or whose answer was lost, goes on
// where it stopped. The head goes last.
import {
	completeRecord,
	recordKey,
	toWireRow,
	type WireRecord,
} from "@retrospend/api-contract/protection-rows";
import { rowPrint, rowsDigest } from "@retrospend/crypto";
import { createChecksum } from "./checksum";
import { type Held, isUnread, openHeld, sameContent } from "./held";
import { onlyRead } from "./lease";
import { memoryStore } from "./memory";
import { gapIn } from "./mended";
import {
	fromVault,
	MAX_TRIES,
	persist,
	VaultFailure,
	waitAfter,
} from "./network";
import { newPeriod, periodIn } from "./period";
import { EMPTY_PLAN, fits, type Plan, planned } from "./plan";
import { pullPages } from "./pull";
import {
	headId,
	isGivenUp,
	openWire,
	type Payload,
	placeOf,
	recordId,
	rowIdOf,
	sealWrite,
} from "./records";
import { openProtectedStore } from "./store";
import type { CacheStore, Host, Keys, ProtectedStore } from "./types";

/** Why an upload stopped, when it was not the connection. */
export class UploadError extends Error {
	override readonly name = "UploadError";
	readonly code: "locked" | "row_too_large" | "not_read_back";
	constructor(code: UploadError["code"], message: string) {
		super(message);
		this.code = code;
	}
}
const locked = () => new UploadError("locked", "The keys are locked");

/** What the vault gave this phone, and what the server checks a switch of protection by. */
export interface Confirmed {
	rows: WireRecord[];
	/** `rowsDigest` of the rows. */
	digest: string;
	/** The head record as the server gave it, by its version and the name of its sealing; version 0 and no name when there is none. */
	head: { id: string; version: number; seal: string };
}
export interface Uploaded extends Confirmed {
	/** Reads only what the vault gave back. */
	store: ProtectedStore;
}

/** The digest the server checks a set of rows by. */
export const digestOf = (
	p: Host["crypto"],
	rows: readonly WireRecord[],
): string =>
	rowsDigest(
		p,
		rows.map((r) => rowPrint(p, recordKey(r), r.row)),
	);

async function heldIn(
	{ crypto: p, keys }: Pick<Host, "crypto" | "keys">,
	cache: CacheStore,
) {
	const now = keys();
	if (!now) throw locked();
	return { p, id: headId(p, now), held: await openHeld(onlyRead(cache)) };
}

const headOf = (
	id: string,
	held: Held | undefined,
	at: "v" | "s",
): Confirmed["head"] => ({
	id,
	version: held?.[at] ?? 0,
	seal: held?.seal ?? "",
});

/** Everything confirmed in a store's cache; pending actions are not in it. */
export async function confirmedIn(
	host: Pick<Host, "crypto" | "keys">,
	cache: CacheStore,
): Promise<Confirmed> {
	const { p, id, held } = await heldIn(host, cache);
	const payloads = [...held.records.values()].flatMap((h) =>
		h.p ? [h.p] : [],
	);
	const rows = (payloads.filter((x) => x.row) as unknown as WireRecord[]).map(
		completeRecord,
	);
	return {
		rows,
		digest: digestOf(p, rows),
		head: headOf(id, held.records.get(id), "v"),
	};
}

/** What this phone can still open of a vault that lost records. More may be lost than it can count: `isUnsure` says so. */
export interface Remaining {
	rows: WireRecord[];
	/** The head as the server has it, also when nobody can open it. */
	head: Confirmed["head"];
	/** Records whose row nobody here can open, or that were given up. */
	lost: number;
	/** Rows among `rows` from an older copy, which lack what was changed since. */
	older: number;
}
export async function remainingIn(
	host: Pick<Host, "crypto" | "keys">,
	cache: CacheStore,
): Promise<Remaining> {
	const { id, held } = await heldIn(host, cache);
	const rows: WireRecord[] = [];
	let [lost, older] = [0, 0];
	// Each record is a row, a deletion or lost.
	for (const [record, one] of held.records) {
		if (record === id) continue;
		if (one.p?.row) {
			rows.push(completeRecord(one.p as unknown as WireRecord));
			if (gapIn(one.p) || isUnread(one)) older++;
		} else if (!one.p || isGivenUp(one.p)) lost++;
	}
	return {
		rows,
		head: headOf(id, held.records.get(id), "s"),
		lost,
		older,
	};
}

/**
 * `rows`: every sealed-class row of the account, from the export route.
 * `period`: the secret of the host's own run, made with `newPeriod` and kept
 * before the first call, so that a run that was cut off goes on in it. A period
 * found in the vault proves nothing: it may be one that ended, whose receipt is
 * still around.
 */
export async function uploadAll(
	host: Omit<Host, "actions" | "cache">,
	rows: readonly WireRecord[],
	{ period: own }: { period?: string } = {},
): Promise<Uploaded> {
	const p = host.crypto;
	// Asked for at each use, as in the store: a session end zeroes them.
	const keys = (): Keys => {
		const now = host.keys();
		if (!now) throw locked();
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

	const period = own ?? newPeriod(p);
	let have: Map<string, Held> | null = null;
	await persist(host, async () => {
		have ??= await vaultNow(host, keys);
		const records = have;
		// After a failed upload, what the vault has is read again.
		have = null;
		const last = records.get(head);
		const checksum = createChecksum(p, keys);
		const isOwn = !!last && !last.bad && periodIn(last.p) === period;
		const headPayload = (writes: Plan["writes"]): Payload => ({
			...(isOwn ? last.p : {}),
			period,
			phones: {},
			// The head speaks of older rows until the end, so what is there counts.
			sum: checksum.after(
				null,
				records,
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
			if (full)
				throw new UploadError("row_too_large", "A row is too large to seal");
			if (isOwn && last.p && checksum.fits(last.p, records)) return false;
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
		const found = await confirmedIn(host, cache);
		if (
			status === "ok" &&
			issues === 0 &&
			found.digest === expected &&
			found.head.version > 0
		)
			return { store, ...found };
		if (tries === MAX_TRIES) {
			if (status === "offline") throw new VaultFailure(undefined);
			throw new UploadError(
				"not_read_back",
				"The vault did not give back what was uploaded",
			);
		}
		await host.sleep(waitAfter(tries));
	}
}

/** Everything the vault holds now, opened. */
async function vaultNow(
	host: Omit<Host, "actions" | "cache">,
	keys: () => Keys,
): Promise<Map<string, Held>> {
	const held = await openHeld(onlyRead(memoryStore()));
	const { wires, ids } = await pullPages(host, undefined);
	const { changed } = held.merge(
		wires,
		(wire) => openWire(host.crypto, keys(), wire),
		ids,
		{ id: headId(host.crypto, keys()), mark: 0 },
	);
	const found = new Map<string, Held>();
	for (const [id, record] of changed) if (record) found.set(id, record);
	return found;
}
