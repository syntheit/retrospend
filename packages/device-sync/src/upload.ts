// Turning protection on: empties the vault, seals every row, uploads them, and
// reads the vault back into a fresh store for the caller to compare with the
// server's answers. There is no progress to keep: one that was interrupted, or
// whose answer was lost, starts over. The head goes last.
import {
	completeRecord,
	recordKey,
	toWireRow,
	type WireRecord,
} from "@retrospend/api-contract/protection-rows";
import type { VaultWriteDto } from "@retrospend/api-contract/vault";
import { rowPrint, rowsDigest, sealedSize } from "@retrospend/crypto";
import { createChecksum, type Sealed } from "./checksum";
import { type Held, isUnread, openHeld } from "./held";
import { onlyRead } from "./lease";
import { memoryStore } from "./memory";
import { unprovenIn } from "./mend";
import { gapIn } from "./mended";
import {
	fromVault,
	MAX_TRIES,
	persist,
	VaultFailure,
	waitAfter,
} from "./network";
import { labelOf, newPeriod } from "./period";
import { EMPTY_PLAN, fits, type Plan, planned } from "./plan";
import {
	headId,
	isGivenUp,
	type Payload,
	recordId,
	rowIdOf,
	sealHead,
	sealOf,
	sealWrite,
} from "./records";
import { NO_SEALING } from "./sealing";
import { isGone } from "./still-there";
import { openProtectedStore } from "./store";
import type { CacheStore, Host, Keys, ProtectedStore } from "./types";

/** Why an upload stopped, when it was not the connection. */
export class UploadError extends Error {
	override readonly name = "UploadError";
	/** `conflict`: the vault is not only this upload's, as when two phones turn protection on at once. */
	readonly code: "locked" | "row_too_large" | "not_read_back" | "conflict";
	constructor(code: UploadError["code"], message: string) {
		super(message);
		this.code = code;
	}
}
const locked = () => new UploadError("locked", "The keys are locked");
const sizeOf = ({ ciphertext }: VaultWriteDto) => ciphertext?.length ?? 0;
const notAlone = () =>
	new UploadError("conflict", "Somebody else wrote to the vault");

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
	seal: held?.seal.name ?? "",
});

/** The row of a record as it leaves the vault: nothing of what the record says of itself goes with it. */
const plainRow = ({ table, row }: Payload): WireRecord[] =>
	row ? [completeRecord({ table, row } as unknown as WireRecord)] : [];

/** Everything confirmed in a store's cache; pending actions are not in it. */
export async function confirmedIn(
	host: Pick<Host, "crypto" | "keys">,
	cache: CacheStore,
): Promise<Confirmed> {
	const { p, id, held } = await heldIn(host, cache);
	const payloads = [...held.records.values()].flatMap((h) =>
		h.p ? [h.p] : [],
	);
	const rows = payloads.flatMap(plainRow);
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
	/** Nobody vouches for the contents (mend.ts, the mark of a head): records may be lost that nobody can count. */
	isUnproven: boolean;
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
			rows.push(...plainRow(one.p));
			if (gapIn(one.p) || isUnread(one)) older++;
		} else if (!one.p || isGivenUp(one.p)) lost++;
	}
	return {
		rows,
		head: headOf(id, held.records.get(id), "s"),
		lost,
		older,
		isUnproven: unprovenIn(held.records.get(id)?.p) !== undefined,
	};
}

/** What a turn-on seals into: the host's vault, which it may empty. No store of a protected account gets that. */
export type UploadHost = Omit<Host, "actions" | "cache"> & {
	vault: {
		/**
		 * Deletes what the vault holds (DELETE /vault). It rejects unless the server
		 * said that this very call did, and with an error of the host's own, which
		 * ends the upload as it is.
		 */
		empty(): Promise<unknown>;
	};
};

/**
 * Empties the vault and fills it anew. `rows`: every sealed-class row of the
 * account, from the export route. `period`: the secret of this vault, made with
 * `newPeriod`; each vault has its own. Nothing of an earlier try is gone on from:
 * what one left may be damaged, or of a row that is gone. So every record is at
 * version 1, and what else is there is not this vault's: somebody turns protection
 * on at the same time, or an upload of an earlier try came late. Or the vault was
 * emptied under this one (still-there.ts). Then this ends
 * (`conflict`), for the caller to begin again.
 */
export async function uploadAll(
	host: UploadHost,
	rows: readonly WireRecord[],
	{ period = newPeriod(host.crypto) }: { period?: string } = {},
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

	const checksum = createChecksum(p, keys);
	const stored = new Map<string, Held>();
	/** The shortest write of each upload that was answered. */
	const uploads: VaultWriteDto[] = [];
	const headPayload = (writes: readonly Sealed[]): Payload => ({
		period,
		phones: {},
		// The head goes last, over every record of this vault.
		...checksum.anew(stored, writes),
	});
	const room = sealedSize(headPayload([]));
	// Nobody saw anything of these before.
	const words = { era: labelOf(p, period), seen: [] };
	await host.vault.empty();
	await persist(host, async () => {
		let plan: Plan = EMPTY_PLAN;
		let full = false;
		for (const [id, payload] of wanted) {
			if (stored.has(id)) continue;
			const writes = new Map(plan.writes).set(id, planned(payload));
			full = !fits({ ...plan, writes }, room);
			if (full) break;
			plan = { ...plan, writes };
		}
		if (full && plan.writes.size === 0)
			throw new UploadError("row_too_large", "A row is too large to seal");
		const sealed = [...plan.writes].map(([id, { payload }]) =>
			sealWrite(p, keys(), id, 0, payload, words),
		);
		if (!full) {
			const names = sealed.map((w) => ({ id: w.id, seal: sealOf(w) }));
			sealed.push(sealHead(p, keys(), 0, headPayload(names)));
		}
		await fromVault(() => host.vault.writes({ writes: sealed })).catch(
			(error: VaultFailure) => {
				throw error.conflict ? notAlone() : error;
			},
		);
		for (const write of sealed) {
			const seal = { ...NO_SEALING, name: sealOf(write) };
			stored.set(write.id, { v: 1, s: 1, seal, own: null, p: null });
		}
		uploads.push(sealed.reduce((a, b) => (sizeOf(b) < sizeOf(a) ? b : a)));
		return full;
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
		// Another phone's vault of the same rows reads just like this one.
		const { name: seal } = stored.get(head)?.seal ?? NO_SEALING;
		if (found.head.version > 0 && found.head.seal !== seal) throw notAlone();
		if (
			status === "ok" &&
			issues === 0 &&
			found.digest === expected &&
			found.head.version > 0
		)
			return { store, ...found };
		// The feed may only lag, or give something back damaged; or somebody emptied
		// the vault since, and then no look will show it.
		if (await isGone(host, uploads)) throw notAlone();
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
