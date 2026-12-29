// A record is one full database row, or its deletion, sealed under a place of
// its own:
//
//   row       {table, row: {every column}, times: {row, <group>: <last change>}}
//   deletion  {table, id, deleted: true, times}, of a leg with its accountId
//   given up  {deleted: true, givenUp: true, mended}: a record nobody could read
//             and no phone here had, so it cannot say which row it was
//   head      {phones: {<phone id>: <id of the last batch it stored>},
//              sum: <checksum of every other record and its version>}
//
// A record id is derived from the table and the row id under a key only the
// account's devices hold, so the server learns neither and two rows never share
// an id. A reader derives the id again from what it opened: an authentic
// payload in another record's place is refused. Keys a reader does not know
// stay in the payload and are written back.

import {
	isRecordModel,
	type RecordModel,
} from "@retrospend/api-contract/protection-inventory";
import {
	recordKey,
	type WireRow,
} from "@retrospend/api-contract/protection-rows";
import type {
	VaultChangesDto,
	VaultWriteDto,
} from "@retrospend/api-contract/vault";
import {
	ALGORITHM_XCHACHA20_POLY1305,
	decodeSealed,
	derivedId,
	encodeSealed,
	FORMAT_VERSION,
	type Json,
	openRecord,
	type Primitives,
	readHeader,
	sealName,
	sealRecord,
	VAULT_ENTITIES,
} from "@retrospend/crypto";
import type { Keys, UnreadableWhy } from "./types";

const SCHEMA_VERSION = 1;

export type Payload = { [key: string]: Json };
export type WireRecordDto = VaultChangesDto["records"][number];
export type Opened =
	/** `seen`: what its writer had seen of the record (sealing.ts); empty for a head. */
	| { payload: Payload; seen: string[] }
	| { bad: "unreadable"; why: UnreadableWhy }
	| { bad: "altered" };
const NEWER: Opened = { bad: "unreadable", why: "newer_app" };

export const isGivenUp = (payload: Payload | null | undefined) =>
	payload?.deleted === true && payload.givenUp === true;

export const headId = (p: Primitives, keys: Keys) =>
	derivedId(p, keys.idKey, ["head"]);

export const recordId = (
	p: Primitives,
	keys: Keys,
	table: string,
	rowId: string,
) => derivedId(p, keys.idKey, [table, rowId]);

/** The row's id as one text: its primary key, or the JSON list of a key with several columns. */
export function rowIdOf(table: RecordModel, row: WireRow): string {
	const [, ...key] = recordKey({ table, row });
	return key.length === 1 ? (key[0] as string) : JSON.stringify(key);
}

/** The table and row id a payload is about, or null for one that names none. */
export function placeOf(
	payload: Payload,
): { table: RecordModel; rowId: string } | null {
	const { table, row, id, deleted } = payload;
	if (typeof table !== "string" || !isRecordModel(table)) return null;
	if (deleted === true)
		return typeof id === "string" ? { table, rowId: id } : null;
	if (row === null || typeof row !== "object" || Array.isArray(row))
		return null;
	return { table, rowId: rowIdOf(table, row) };
}

const placeInVault = (
	keys: Keys,
	id: string,
	version: number,
	head: boolean,
) => ({
	userId: keys.userId,
	recordId: id,
	version,
	...(head ? VAULT_ENTITIES.head : VAULT_ENTITIES.row),
});

/** Opens the records of one pull. It never throws: one that is not ours says why instead. */
export function opener(
	p: Primitives,
	keys: Keys,
): (wire: WireRecordDto) => Opened {
	const idOfHead = headId(p, keys);
	return (wire) => opened(p, keys, wire, wire.id === idOfHead);
}
export const openWire = (p: Primitives, keys: Keys, wire: WireRecordDto) =>
	opener(p, keys)(wire);

function opened(
	p: Primitives,
	keys: Keys,
	wire: WireRecordDto,
	head: boolean,
): Opened {
	// A deletion is a sealed record too: nobody but a device can delete.
	if (wire.ciphertext === null) return { bad: "altered" };
	try {
		const sealed = decodeSealed(wire.ciphertext);
		const header = readHeader(sealed);
		// Nothing vouches for these two bytes yet, but a newer form of a record
		// looks the same as a damaged one here, and must never be given up.
		if (
			header.version !== FORMAT_VERSION ||
			header.algorithm !== ALGORITHM_XCHACHA20_POLY1305
		)
			return NEWER;
		if (!keys.find(header.keyId))
			return { bad: "unreadable", why: "missing_key" };
		const { schemaVersion, record } = openRecord(
			p,
			keys.find,
			placeInVault(keys, wire.id, wire.version, head),
			sealed,
		);
		if (schemaVersion > SCHEMA_VERSION) return NEWER;
		if (head || isGivenUp(record)) return { payload: record, seen: [] };
		// It is a phone's own work, in a form this one does not know.
		const place = placeOf(record);
		if (!place) return NEWER;
		return recordId(p, keys, place.table, place.rowId) === wire.id
			? { payload: record, seen: [] }
			: { bad: "altered" };
	} catch {
		return { bad: "altered" };
	}
}

/** The name of the sealing the server gave (crypto `sealName`), also of one that nobody can open; empty when there is none, which no commit takes. */
export function sealOf({
	ciphertext,
}: Pick<WireRecordDto, "ciphertext">): string {
	try {
		return ciphertext === null ? "" : sealName(decodeSealed(ciphertext));
	} catch {
		return "";
	}
}

/** The write that makes `payload` version `base + 1` of the record. */
export function sealWrite(
	p: Primitives,
	keys: Keys,
	id: string,
	base: number,
	payload: Payload,
): VaultWriteDto {
	const place = placeInVault(keys, id, base + 1, id === headId(p, keys));
	return {
		id,
		collectionId: place.collectionId,
		entity: place.entity,
		baseVersion: base,
		ciphertext: encodeSealed(
			sealRecord(p, keys.sealWith, place, SCHEMA_VERSION, payload),
		),
	};
}
